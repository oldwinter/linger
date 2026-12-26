package app

import (
	"context"
	"errors"
	"reflect"
)

const maxErrorTraversalSteps = 64

type causeSummary struct {
	valid        bool
	hasMultiJoin bool
	hasDeadline  bool
	allDeadline  bool
	allCanceled  bool
}

// isRequestCanceledError reports whether err is solely caused by cancellation
// of the HTTP request context, including context.WithCancelCause causes such as
// mobilegateway stream resets propagated by net/http Transport.RoundTrip.
// Deadlines (including WithCancelCause(context.DeadlineExceeded)), live
// requests, mixed causes, mixed failures, and malformed errors return false.
func isRequestCanceledError(reqCtx context.Context, err error) bool {
	if reqCtx == nil || isNilError(err) || !errors.Is(reqCtx.Err(), context.Canceled) {
		return false
	}
	steps := 0
	normCause, ok := unwrapSingleChildJoin(context.Cause(reqCtx), &steps)
	if !ok {
		return false
	}
	causeInfo := inspectCauseTree(normCause, &steps)
	if !causeInfo.valid || causeInfo.hasDeadline {
		return false
	}
	if causeInfo.hasMultiJoin && !causeInfo.allCanceled {
		return false
	}
	matchCause := normCause
	if causeInfo.hasMultiJoin {
		matchCause = nil
	}
	return onlyMatchingError(err, matchCause, func(leaf error) (bool, bool) {
		isDeadline, ok := safeLeafMatches(leaf, context.DeadlineExceeded)
		if !ok || isDeadline {
			return false, ok
		}
		return safeLeafMatches(leaf, context.Canceled)
	}, &steps)
}

// isRequestDeadlineError reports whether err is solely caused by a deadline
// timeout: either an upstream/probe context.DeadlineExceeded, a request context
// deadline (including context.WithTimeoutCause / context.WithDeadlineCause
// custom causes), or a request canceled with a pure context.DeadlineExceeded
// cause (where HTTP/2 transports may propagate ctx.Err() == context.Canceled
// while HTTP/1.1 propagates context.Cause(ctx)). Mixed causes, mixed failures,
// and malformed errors always return false.
func isRequestDeadlineError(reqCtx context.Context, err error) bool {
	if isNilError(err) {
		return false
	}
	steps := 0
	var matchCause error
	allowCanceledLeaf := false
	if reqCtx != nil && reqCtx.Err() != nil {
		normCause, ok := unwrapSingleChildJoin(context.Cause(reqCtx), &steps)
		if !ok {
			return false
		}
		causeInfo := inspectCauseTree(normCause, &steps)
		if !causeInfo.valid {
			return false
		}
		switch {
		case errors.Is(reqCtx.Err(), context.DeadlineExceeded):
			if causeInfo.hasMultiJoin && !causeInfo.allDeadline {
				return false
			}
			if !causeInfo.hasMultiJoin {
				matchCause = normCause
			}
		case causeInfo.hasDeadline:
			if !causeInfo.allDeadline {
				return false
			}
			if !causeInfo.hasMultiJoin {
				matchCause = normCause
			}
			allowCanceledLeaf = true
		}
	}
	return onlyMatchingError(err, matchCause, func(leaf error) (bool, bool) {
		isDeadline, ok := safeLeafMatches(leaf, context.DeadlineExceeded)
		if !ok {
			return false, false
		}
		if isDeadline {
			return true, true
		}
		if allowCanceledLeaf {
			return safeLeafMatches(leaf, context.Canceled)
		}
		return false, true
	}, &steps)
}

// inspectCauseTree validates a request context cause tree using bounded,
// typed-nil-safe, panic-safe traversal so mixed multi-child causes and
// malformed custom errors cannot hide failures or crash handlers.
func inspectCauseTree(err error, steps *int) causeSummary {
	err, ok := unwrapSingleChildJoin(err, steps)
	if !ok {
		return causeSummary{}
	}
	children, hasMulti, ok := safeUnwrapMulti(err)
	if !ok {
		return causeSummary{}
	}
	if hasMulti {
		summary := causeSummary{
			valid:       true,
			allDeadline: true,
			allCanceled: true,
		}
		nonNil := 0
		for _, child := range children {
			if child == nil {
				continue
			}
			if isNilError(child) {
				return causeSummary{}
			}
			nonNil++
			childSummary := inspectCauseTree(child, steps)
			if !childSummary.valid {
				return causeSummary{}
			}
			summary.hasMultiJoin = true
			summary.hasDeadline = summary.hasDeadline || childSummary.hasDeadline
			summary.allDeadline = summary.allDeadline && childSummary.allDeadline
			summary.allCanceled = summary.allCanceled && childSummary.allCanceled
		}
		if nonNil == 0 {
			return causeSummary{}
		}
		return summary
	}
	hasSingle, ok, inner := safeUnwrapSingle(err)
	if !ok {
		return causeSummary{}
	}
	if hasSingle && inner != nil {
		return inspectCauseTree(inner, steps)
	}
	isDeadline, ok := safeLeafMatches(err, context.DeadlineExceeded)
	if !ok {
		return causeSummary{}
	}
	isCanceled, ok := safeLeafMatches(err, context.Canceled)
	if !ok {
		return causeSummary{}
	}
	return causeSummary{
		valid:       true,
		hasDeadline: isDeadline,
		allDeadline: isDeadline,
		allCanceled: isCanceled,
	}
}

// onlyMatchingError walks err's unwrap tree and reports whether every branch
// ends in a leaf accepted by matchLeaf or reaches the exact propagated cause
// value. Non-nil single-error wrappers are always descended into unless the
// node itself is the exact propagated cause, so a wrapper claiming Is(primary)
// cannot hide an underlying fault.
func onlyMatchingError(err, cause error, matchLeaf func(error) (bool, bool), steps *int) bool {
	err, ok := unwrapSingleChildJoin(err, steps)
	if !ok {
		return false
	}
	if cause != nil && sameErrorValue(err, cause) {
		return true
	}
	children, hasMulti, ok := safeUnwrapMulti(err)
	if !ok {
		return false
	}
	if hasMulti {
		nonNil := 0
		for _, child := range children {
			if child == nil {
				continue
			}
			if isNilError(child) {
				return false
			}
			nonNil++
			if !onlyMatchingError(child, cause, matchLeaf, steps) {
				return false
			}
		}
		return nonNil > 0
	}
	hasSingle, ok, inner := safeUnwrapSingle(err)
	if !ok {
		return false
	}
	if hasSingle && inner != nil {
		return onlyMatchingError(inner, cause, matchLeaf, steps)
	}
	matched, ok := matchLeaf(err)
	return ok && matched
}

// unwrapSingleChildJoin peels multi-error wrappers (such as errors.Join(e, nil))
// that contain exactly one non-nil child error, leaving empty joins,
// multi-child joins, and non-join errors intact.
func unwrapSingleChildJoin(err error, steps *int) (error, bool) {
	for {
		if isNilError(err) || !consumeErrorStep(steps) {
			return nil, false
		}
		children, hasMulti, ok := safeUnwrapMulti(err)
		if !ok {
			return nil, false
		}
		if !hasMulti {
			return err, true
		}
		var single error
		count := 0
		for _, child := range children {
			if child == nil {
				continue
			}
			if isNilError(child) {
				return nil, false
			}
			single = child
			count++
			if count > 1 {
				return err, true
			}
		}
		if count != 1 {
			return err, true
		}
		err = single
	}
}

func consumeErrorStep(steps *int) bool {
	if *steps >= maxErrorTraversalSteps {
		return false
	}
	*steps++
	return true
}

// isNilError reports whether err is nil or holds a typed-nil value (such as
// (*url.Error)(nil)), which would panic if Unwrap or Is were invoked on it.
func isNilError(err error) bool {
	if err == nil {
		return true
	}
	v := reflect.ValueOf(err)
	switch v.Kind() {
	case reflect.Pointer, reflect.Interface, reflect.Slice, reflect.Map, reflect.Func, reflect.Chan:
		return v.IsNil()
	default:
		return false
	}
}

func safeUnwrapMulti(err error) (children []error, hasMulti, ok bool) {
	if isNilError(err) {
		return nil, false, false
	}
	joined, isMulti := err.(interface{ Unwrap() []error })
	if !isMulti {
		return nil, false, true
	}
	defer func() {
		if recover() != nil {
			children = nil
			hasMulti = true
			ok = false
		}
	}()
	return joined.Unwrap(), true, true
}

func safeUnwrapSingle(err error) (hasSingle, ok bool, inner error) {
	if isNilError(err) {
		return false, false, nil
	}
	wrapped, isSingle := err.(interface{ Unwrap() error })
	if !isSingle {
		return false, true, nil
	}
	defer func() {
		if recover() != nil {
			hasSingle = true
			ok = false
			inner = nil
		}
	}()
	return true, true, wrapped.Unwrap()
}

func safeLeafMatches(leaf, target error) (matched, ok bool) {
	if isNilError(leaf) || isNilError(target) {
		return false, false
	}
	if sameErrorValue(leaf, target) {
		return true, true
	}
	custom, hasIs := leaf.(interface{ Is(error) bool })
	if !hasIs {
		return false, true
	}
	defer func() {
		if recover() != nil {
			matched = false
			ok = false
		}
	}()
	return custom.Is(target), true
}

// sameErrorValue reports whether err and target hold identical comparable
// dynamic values, avoiding runtime panics on typed-nil values or structs
// wrapping a slice, map, or func inside an interface field.
func sameErrorValue(err, target error) bool {
	if isNilError(err) || isNilError(target) {
		return false
	}
	ev := reflect.ValueOf(err)
	tv := reflect.ValueOf(target)
	if ev.Type() != tv.Type() || !ev.Comparable() || !tv.Comparable() {
		return false
	}
	return ev.Interface() == tv.Interface()
}
