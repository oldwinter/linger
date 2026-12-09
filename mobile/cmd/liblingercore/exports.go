// Package main exposes the C ABI shared/archive library entrypoint for
// Linger Mobile's shared Go core (Android -buildmode=c-shared, iOS -buildmode=c-archive).
//
// Build (host macOS smoke check):
//
//	CGO_ENABLED=1 go build -tags corebridge -buildmode=c-shared -o liblingercore.dylib ./cmd/liblingercore
//
// Build (Android arm64-v8a with 16 KB ELF page alignment):
//
//	GOOS=android GOARCH=arm64 CGO_ENABLED=1 \
//	  CC="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/darwin-x86_64/bin/aarch64-linux-android26-clang" \
//	  CGO_LDFLAGS="-Wl,-z,max-page-size=16384" \
//	  go build -trimpath -tags corebridge -buildmode=c-shared -ldflags "-s -w" \
//	  -o android/app/src/main/jniLibs/arm64-v8a/liblingercore.so ./cmd/liblingercore
package main

/*
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>

typedef struct {
	char*  ptr;
	size_t len;
} LingerBuf;

typedef void      (*LingerEventFn)(void* ctx, const char* data, size_t len);
typedef LingerBuf (*LingerHostCallFn)(void* ctx, const char* req, size_t len);

static inline void linger_invoke_event(LingerEventFn fn, void* ctx, const char* data, size_t len) {
	if (fn != NULL) {
		fn(ctx, data, len);
	}
}

static inline LingerBuf linger_invoke_host_call(LingerHostCallFn fn, void* ctx, const char* req, size_t len) {
	if (fn == NULL) {
		LingerBuf empty = { NULL, 0 };
		return empty;
	}
	return fn(ctx, req, len);
}
*/
import "C"

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sync"
	"unsafe"

	"github.com/oldwinter/linger/mobile/corebridge"
)

// maxCABIInputBytes caps C-to-Go buffer copies well below math.MaxInt32 to prevent
// C.int truncation panics and unbounded mobile heap allocations.
const maxCABIInputBytes = 64 << 20

type runtimeHandle struct {
	rt *corebridge.Runtime
	wg sync.WaitGroup
}

var (
	errPayloadTooLarge = errors.New("liblingercore: payload exceeds maximum allowed size")

	// lifecycleMu serializes linger_start and linger_stop so concurrent swaps
	// cannot double-stop or leak an initialized Runtime.
	lifecycleMu sync.Mutex
	runtimeMu   sync.RWMutex
	activeRT    *runtimeHandle
)

func acquireActiveRuntime() *runtimeHandle {
	runtimeMu.RLock()
	h := activeRT
	if h != nil {
		h.wg.Add(1)
	}
	runtimeMu.RUnlock()
	return h
}

type cHostBridge struct {
	ctx      unsafe.Pointer
	onEvent  C.LingerEventFn
	callHost C.LingerHostCallFn
}

func (h cHostBridge) OnEvent(eventJSON []byte) {
	if h.onEvent == nil || len(eventJSON) == 0 {
		return
	}
	cPtr := C.CBytes(eventJSON)
	defer C.free(cPtr)
	C.linger_invoke_event(h.onEvent, h.ctx, (*C.char)(cPtr), C.size_t(len(eventJSON)))
}

func (h cHostBridge) CallHost(reqJSON []byte) ([]byte, error) {
	if h.callHost == nil {
		return nil, errors.ErrUnsupported
	}
	var cPtr unsafe.Pointer
	if len(reqJSON) > 0 {
		cPtr = C.CBytes(reqJSON)
		defer C.free(cPtr)
	}
	resp := C.linger_invoke_host_call(h.callHost, h.ctx, (*C.char)(cPtr), C.size_t(len(reqJSON)))
	if resp.ptr == nil || resp.len == 0 {
		if resp.ptr != nil {
			C.free(unsafe.Pointer(resp.ptr))
		}
		return nil, errors.New("liblingercore: host bridge returned empty response")
	}
	defer C.free(unsafe.Pointer(resp.ptr))
	if resp.len > C.size_t(maxCABIInputBytes) || resp.len > C.size_t(math.MaxInt32) {
		return nil, errPayloadTooLarge
	}
	return C.GoBytes(unsafe.Pointer(resp.ptr), C.int(resp.len)), nil
}

func bytesToBuf(b []byte) C.LingerBuf {
	if len(b) == 0 {
		return C.LingerBuf{}
	}
	ptr := C.CBytes(b)
	return C.LingerBuf{
		ptr: (*C.char)(ptr),
		len: C.size_t(len(b)),
	}
}

func cInputToBytes(ptr *C.char, length C.size_t) ([]byte, error) {
	if ptr == nil || length == 0 {
		return nil, nil
	}
	if length > C.size_t(maxCABIInputBytes) || length > C.size_t(math.MaxInt32) {
		return nil, errPayloadTooLarge
	}
	return C.GoBytes(unsafe.Pointer(ptr), C.int(length)), nil
}

func marshalErrorEnvelope(code, message string) []byte {
	raw, _ := json.Marshal(struct {
		V       int    `json:"v"`
		OK      bool   `json:"ok"`
		Code    string `json:"code"`
		Message string `json:"message"`
	}{
		V:       corebridge.SchemaVersion,
		OK:      false,
		Code:    code,
		Message: message,
	})
	return raw
}

// linger_start initializes (or replaces) the process-wide Linger Go core runtime.
// Returns 0 on success. On failure, returns non-zero and writes a JSON error
// envelope to *err_out (when non-NULL); the caller must free err_out->ptr via linger_free.
//
//export linger_start
func linger_start(
	cfg *C.char,
	cfgLen C.size_t,
	hostCtx unsafe.Pointer,
	onEvent C.LingerEventFn,
	callHost C.LingerHostCallFn,
	errOut *C.LingerBuf,
) (rc C.int32_t) {
	defer func() {
		if r := recover(); r != nil {
			if errOut != nil {
				*errOut = bytesToBuf(marshalErrorEnvelope("INTERNAL_PANIC", fmt.Sprint(r)))
			}
			rc = -2
		}
	}()

	cfgBytes, err := cInputToBytes(cfg, cfgLen)
	if err != nil {
		if errOut != nil {
			*errOut = bytesToBuf(marshalErrorEnvelope("PAYLOAD_TOO_LARGE", err.Error()))
		}
		return -1
	}

	var host corebridge.HostBridge
	if onEvent != nil || callHost != nil {
		host = cHostBridge{
			ctx:      hostCtx,
			onEvent:  onEvent,
			callHost: callHost,
		}
	}

	lifecycleMu.Lock()
	defer lifecycleMu.Unlock()

	rt, err := corebridge.Start(cfgBytes, host)
	if err != nil {
		if errOut != nil {
			*errOut = bytesToBuf(marshalErrorEnvelope("START_FAILED", err.Error()))
		}
		return -1
	}

	next := &runtimeHandle{rt: rt}
	runtimeMu.Lock()
	prev := activeRT
	activeRT = next
	runtimeMu.Unlock()
	if prev != nil {
		_ = prev.rt.Stop()
		prev.wg.Wait()
	}
	return 0
}

// linger_dispatch executes one JSON action envelope and returns a JSON response
// envelope allocated on the C heap. Caller must free ret.ptr with linger_free.
//
//export linger_dispatch
func linger_dispatch(action *C.char, length C.size_t) (out C.LingerBuf) {
	defer func() {
		if r := recover(); r != nil {
			out = bytesToBuf(marshalErrorEnvelope("INTERNAL_PANIC", fmt.Sprint(r)))
		}
	}()

	h := acquireActiveRuntime()
	if h == nil {
		return bytesToBuf(marshalErrorEnvelope("NOT_STARTED", "corebridge runtime is not started"))
	}
	defer h.wg.Done()
	actionBytes, err := cInputToBytes(action, length)
	if err != nil {
		return bytesToBuf(marshalErrorEnvelope("PAYLOAD_TOO_LARGE", err.Error()))
	}
	resp, err := h.rt.Dispatch(actionBytes)
	if len(resp) > 0 {
		return bytesToBuf(resp)
	}
	if err != nil {
		return bytesToBuf(marshalErrorEnvelope("DISPATCH_ERROR", err.Error()))
	}
	return bytesToBuf(marshalErrorEnvelope("EMPTY_RESPONSE", "empty dispatch response"))
}

// linger_snapshot reads revision-stamped JSON snapshot scope(s) allocated on the
// C heap. Caller must free ret.ptr with linger_free.
//
//export linger_snapshot
func linger_snapshot(scope *C.char, length C.size_t) (out C.LingerBuf) {
	defer func() {
		if r := recover(); r != nil {
			out = bytesToBuf(marshalErrorEnvelope("INTERNAL_PANIC", fmt.Sprint(r)))
		}
	}()

	h := acquireActiveRuntime()
	if h == nil {
		return bytesToBuf(marshalErrorEnvelope("NOT_STARTED", "corebridge runtime is not started"))
	}
	defer h.wg.Done()
	scopeBytes, err := cInputToBytes(scope, length)
	if err != nil {
		return bytesToBuf(marshalErrorEnvelope("PAYLOAD_TOO_LARGE", err.Error()))
	}
	resp, err := h.rt.Snapshot(scopeBytes)
	if len(resp) > 0 {
		return bytesToBuf(resp)
	}
	if err != nil {
		return bytesToBuf(marshalErrorEnvelope("SNAPSHOT_ERROR", err.Error()))
	}
	return bytesToBuf(marshalErrorEnvelope("EMPTY_RESPONSE", "empty snapshot response"))
}

// linger_stop gracefully shuts down the active runtime. Idempotent. Returns 0 on success.
//
//export linger_stop
func linger_stop() (rc C.int32_t) {
	defer func() {
		if r := recover(); r != nil {
			rc = -2
		}
	}()

	lifecycleMu.Lock()
	defer lifecycleMu.Unlock()

	runtimeMu.Lock()
	h := activeRT
	activeRT = nil
	runtimeMu.Unlock()
	if h == nil {
		return 0
	}
	stopErr := h.rt.Stop()
	h.wg.Wait()
	if stopErr != nil {
		return -1
	}
	return 0
}

// linger_free releases heap memory returned inside a LingerBuf by this library.
//
//export linger_free
func linger_free(ptr *C.char) {
	if ptr != nil {
		C.free(unsafe.Pointer(ptr))
	}
}

func main() {}
