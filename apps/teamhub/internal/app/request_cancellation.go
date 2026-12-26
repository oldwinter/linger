package app

import (
	"context"
	"errors"
	"fmt"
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

// safeErrorIs reports whether any node in err's unwrap tree matches target,
// using bounded, typed-nil-safe, panic-recovering traversal.
func safeErrorIs(err, target error) bool {
	if isNilError(err) || isNilError(target) {
		return false
	}
	steps := 0
	return walkErrorIs(err, target, &steps)
}

func walkErrorIs(err, target error, steps *int) bool {
	if isNilError(err) || !consumeErrorStep(steps) {
		return false
	}
	matched, ok := safeLeafMatches(err, target)
	if !ok {
		return false
	}
	if matched {
		return true
	}
	children, hasMulti, ok := safeUnwrapMulti(err)
	if !ok {
		return false
	}
	if hasMulti {
		for _, child := range children {
			if walkErrorIs(child, target, steps) {
				return true
			}
		}
		return false
	}
	hasSingle, ok, inner := safeUnwrapSingle(err)
	if !ok || !hasSingle || inner == nil {
		return false
	}
	return walkErrorIs(inner, target, steps)
}

// safeErrorIsUnmixed reports whether every leaf in err's unwrap tree matches
// target (peeling single-child joins such as errors.Join(target, nil) while
// rejecting multi-child joins containing any unrelated branch).
func safeErrorIsUnmixed(err, target error) bool {
	if isNilError(err) || isNilError(target) {
		return false
	}
	steps := 0
	return onlyMatchingError(err, nil, func(leaf error) (bool, bool) {
		return safeLeafMatches(leaf, target)
	}, &steps)
}

// safeErrorAs finds the first non-nil error of type T in err's unwrap tree,
// using bounded, typed-nil-safe, panic-recovering traversal.
func safeErrorAs[T error](err error) (T, bool) {
	var zero T
	if isNilError(err) {
		return zero, false
	}
	steps := 0
	return walkErrorAs[T](err, &steps)
}

func walkErrorAs[T error](err error, steps *int) (T, bool) {
	var zero T
	if isNilError(err) || !consumeErrorStep(steps) {
		return zero, false
	}
	if val, matched, ok := matchErrorType[T](err); !ok {
		return zero, false
	} else if matched {
		return val, true
	}
	children, hasMulti, ok := safeUnwrapMulti(err)
	if !ok {
		return zero, false
	}
	if hasMulti {
		for _, child := range children {
			if val, matched := walkErrorAs[T](child, steps); matched {
				return val, true
			}
		}
		return zero, false
	}
	hasSingle, ok, inner := safeUnwrapSingle(err)
	if !ok || !hasSingle || inner == nil {
		return zero, false
	}
	return walkErrorAs[T](inner, steps)
}

// safeErrorAsUnmixed extracts a non-nil leaf error of type T from an unmixed
// single-error chain (allowing single-child joins like errors.Join(e, nil)),
// rejecting multi-child joins, typed-nil values, panicking Unwrap/As methods,
// and cycles exceeding maxErrorTraversalSteps.
func safeErrorAsUnmixed[T error](err error) (T, bool) {
	var zero T
	steps := 0
	for {
		var ok bool
		err, ok = unwrapSingleChildJoin(err, &steps)
		if !ok {
			return zero, false
		}
		_, hasMulti, ok := safeUnwrapMulti(err)
		if !ok || hasMulti {
			return zero, false
		}
		hasSingle, ok, inner := safeUnwrapSingle(err)
		if !ok {
			return zero, false
		}
		if hasSingle && inner != nil {
			err = inner
			continue
		}
		val, matched, ok := matchErrorType[T](err)
		return val, ok && matched
	}
}

func matchErrorType[T error](err error) (val T, matched, ok bool) {
	if direct, isType := err.(T); isType && !isNilError(direct) { //nolint:errorlint // walks the Unwrap tree explicitly with bounded, typed-nil-safe traversal
		return direct, true, true
	}
	custom, hasAs := err.(interface{ As(any) bool })
	if !hasAs {
		return val, false, true
	}
	defer func() {
		if recover() != nil {
			var zero T
			val = zero
			matched = false
			ok = false
		}
	}()
	if custom.As(&val) && !isNilError(val) {
		return val, true, true
	}
	return val, false, true
}

// safeErrorLogValue returns err unchanged when its unwrap tree is acyclic,
// bounded, and free of typed-nil or panicking Unwrap nodes. For malformed
// error trees (such as cyclic *url.Error chains whose Error() method would
// overflow the stack inside slog), it returns a fixed diagnostic string
// without invoking err.Error().
func safeErrorLogValue(err error) any {
	if err == nil {
		return nil
	}
	if isNilError(err) {
		return fmt.Sprintf("malformed error (%T): typed nil", err)
	}
	steps := 0
	if reason := validateErrorLogTree(err, nil, &steps); reason != "" {
		return fmt.Sprintf("malformed error (%T): %s", err, reason)
	}
	return err
}

func validateErrorLogTree(err error, path []error, steps *int) string {
	if isNilError(err) {
		return "typed nil"
	}
	if !consumeErrorStep(steps) {
		return "unwrap depth exceeded"
	}
	for _, ancestor := range path {
		if sameErrorValue(err, ancestor) {
			return "unwrap cycle"
		}
	}
	path = append(path, err)

	children, hasMulti, ok := safeUnwrapMulti(err)
	if !ok {
		return "unwrap panic"
	}
	if hasMulti {
		for _, child := range children {
			if child == nil {
				continue
			}
			if reason := validateErrorLogTree(child, path, steps); reason != "" {
				return reason
			}
		}
		return ""
	}
	hasSingle, ok, inner := safeUnwrapSingle(err)
	if !ok {
		return "unwrap panic"
	}
	if hasSingle && inner != nil {
		return validateErrorLogTree(inner, path, steps)
	}
	return ""
}
