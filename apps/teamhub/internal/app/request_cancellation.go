package app

import (
	"context"
	"errors"
	"reflect"
)

// isRequestCanceledError reports whether err is solely caused by cancellation
// of the HTTP request context, including context.WithCancelCause causes such as
// mobilegateway stream resets propagated by net/http Transport.RoundTrip.
// Deadlines (including WithCancelCause(context.DeadlineExceeded)), live
// requests, and mixed failures always return false.
func isRequestCanceledError(reqCtx context.Context, err error) bool {
	if reqCtx == nil || err == nil || !errors.Is(reqCtx.Err(), context.Canceled) {
		return false
	}
	reqCause := context.Cause(reqCtx)
	if errors.Is(reqCause, context.DeadlineExceeded) || errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	return onlyMatchingError(err, unwrapSingleChildJoin(reqCause), func(leaf error) bool {
		return errors.Is(leaf, context.Canceled)
	})
}

// isRequestDeadlineError reports whether err is solely caused by a deadline
// timeout: either an upstream/probe context.DeadlineExceeded, a request context
// deadline (including context.WithTimeoutCause / context.WithDeadlineCause
// custom causes), or a request canceled with a context.DeadlineExceeded cause
// (where HTTP/2 transports may propagate ctx.Err() == context.Canceled while
// HTTP/1.1 propagates context.Cause(ctx)). Mixed failures always return false.
func isRequestDeadlineError(reqCtx context.Context, err error) bool {
	if err == nil {
		return false
	}
	var reqCause error
	allowCanceledLeaf := false
	if reqCtx != nil && reqCtx.Err() != nil {
		cause := context.Cause(reqCtx)
		switch {
		case errors.Is(reqCtx.Err(), context.DeadlineExceeded):
			reqCause = unwrapSingleChildJoin(cause)
		case errors.Is(cause, context.DeadlineExceeded):
			reqCause = unwrapSingleChildJoin(cause)
			allowCanceledLeaf = true
		}
	}
	return onlyMatchingError(err, reqCause, func(leaf error) bool {
		if errors.Is(leaf, context.DeadlineExceeded) {
			return true
		}
		return allowCanceledLeaf && errors.Is(leaf, context.Canceled)
	})
}

// onlyMatchingError walks err's unwrap tree and reports whether every branch
// ends in a leaf accepted by matchLeaf or reaches the exact propagated cause
// value. Non-nil single-error wrappers are always descended into unless the
// node itself is the exact propagated cause, so a wrapper claiming Is(primary)
// cannot hide an underlying fault.
func onlyMatchingError(err, cause error, matchLeaf func(error) bool) bool {
	if err == nil {
		return false
	}
	err = unwrapSingleChildJoin(err)
	if err == nil {
		return false
	}
	if cause != nil && sameErrorValue(err, cause) {
		return true
	}
	if joined, ok := err.(interface{ Unwrap() []error }); ok {
		nonNil := 0
		for _, child := range joined.Unwrap() {
			if child == nil {
				continue
			}
			nonNil++
			if !onlyMatchingError(child, cause, matchLeaf) {
				return false
			}
		}
		return nonNil > 0
	}
	if wrapped, ok := err.(interface{ Unwrap() error }); ok {
		if inner := wrapped.Unwrap(); inner != nil {
			return onlyMatchingError(inner, cause, matchLeaf)
		}
	}
	return matchLeaf(err)
}

// unwrapSingleChildJoin peels multi-error wrappers (such as errors.Join(e, nil))
// that contain exactly one non-nil child error, leaving empty joins,
// multi-child joins, and non-join errors intact.
func unwrapSingleChildJoin(err error) error {
	for err != nil {
		joined, ok := err.(interface{ Unwrap() []error })
		if !ok {
			return err
		}
		var single error
		count := 0
		for _, child := range joined.Unwrap() {
			if child == nil {
				continue
			}
			single = child
			count++
			if count > 1 {
				return err
			}
		}
		if count != 1 {
			return err
		}
		err = single
	}
	return nil
}

// sameErrorValue reports whether err and target hold identical comparable
// dynamic values, avoiding runtime panics when an error value wraps a slice,
// map, or func inside an interface field.
func sameErrorValue(err, target error) bool {
	if err == nil || target == nil {
		return false
	}
	ev := reflect.ValueOf(err)
	tv := reflect.ValueOf(target)
	if ev.Type() != tv.Type() || !ev.Comparable() || !tv.Comparable() {
		return false
	}
	return ev.Interface() == tv.Interface()
}
