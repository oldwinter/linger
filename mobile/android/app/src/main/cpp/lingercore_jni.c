#include <jni.h>
#include <limits.h>
#include <pthread.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#if defined(__ANDROID__)
#include <android/log.h>
#define LINGER_LOG_ERR(...) \
    __android_log_print(ANDROID_LOG_ERROR, "LingerCoreJNI", __VA_ARGS__)
#else
#define LINGER_LOG_ERR(...) ((void)0)
#endif

#include "liblingercore.h"

#define LINGER_BRIDGE_SLOTS 4

typedef struct {
    uintptr_t id;
    jobject host_bridge;
    jmethodID on_event_mid;
    jmethodID call_host_mid;
} LingerBridgeSlot;

static pthread_mutex_t g_lifecycle_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t g_state_mu = PTHREAD_MUTEX_INITIALIZER;
static JavaVM* g_jvm = NULL;
static uintptr_t g_next_bridge_id = 1;
static uintptr_t g_active_bridge_id = 0;
static LingerBridgeSlot g_bridge_slots[LINGER_BRIDGE_SLOTS];

static LingerBridgeSlot* find_bridge_slot_locked(uintptr_t id) {
    if (id == 0) {
        return NULL;
    }
    for (size_t i = 0; i < LINGER_BRIDGE_SLOTS; i++) {
        if (g_bridge_slots[i].id == id && g_bridge_slots[i].host_bridge != NULL) {
            return &g_bridge_slots[i];
        }
    }
    return NULL;
}

static uintptr_t alloc_bridge_slot_locked(
    jobject bridge,
    jmethodID on_event_mid,
    jmethodID call_host_mid
) {
    for (size_t i = 0; i < LINGER_BRIDGE_SLOTS; i++) {
        if (g_bridge_slots[i].id == 0) {
            uintptr_t id = g_next_bridge_id++;
            if (id == 0) {
                id = g_next_bridge_id++;
            }
            while (id == 0 || find_bridge_slot_locked(id) != NULL) {
                id = g_next_bridge_id++;
            }
            g_bridge_slots[i].id = id;
            g_bridge_slots[i].host_bridge = bridge;
            g_bridge_slots[i].on_event_mid = on_event_mid;
            g_bridge_slots[i].call_host_mid = call_host_mid;
            return id;
        }
    }
    return 0;
}

static jobject remove_bridge_slot_locked(uintptr_t id) {
    if (id == 0) {
        return NULL;
    }
    for (size_t i = 0; i < LINGER_BRIDGE_SLOTS; i++) {
        if (g_bridge_slots[i].id == id) {
            jobject removed = g_bridge_slots[i].host_bridge;
            g_bridge_slots[i].id = 0;
            g_bridge_slots[i].host_bridge = NULL;
            g_bridge_slots[i].on_event_mid = NULL;
            g_bridge_slots[i].call_host_mid = NULL;
            return removed;
        }
    }
    return NULL;
}

static JNIEnv* linger_attach_thread(JavaVM* vm, int* did_attach) {
    *did_attach = 0;
    if (vm == NULL) {
        return NULL;
    }

    void* existing = NULL;
    jint status = (*vm)->GetEnv(vm, &existing, JNI_VERSION_1_6);
    if (status == JNI_OK) {
        return (JNIEnv*)existing;
    }
    if (status != JNI_EDETACHED) {
        return NULL;
    }

    JNIEnv* attached = NULL;
#if defined(__ANDROID__)
    status = (*vm)->AttachCurrentThread(vm, &attached, NULL);
#else
    void* raw_env = NULL;
    status = (*vm)->AttachCurrentThread(vm, &raw_env, NULL);
    attached = (JNIEnv*)raw_env;
#endif
    if (status != JNI_OK || attached == NULL) {
        return NULL;
    }
    *did_attach = 1;
    return attached;
}

static void linger_detach_thread(JavaVM* vm, int did_attach) {
    if (did_attach && vm != NULL) {
        (*vm)->DetachCurrentThread(vm);
    }
}

static jbyteArray bytes_to_jbyte_array(JNIEnv* env, const char* data, size_t len) {
    if (env == NULL) {
        return NULL;
    }
    if (len > (size_t)INT_MAX) {
        return NULL;
    }
    jsize jlen = (jsize)len;
    jbyteArray arr = (*env)->NewByteArray(env, jlen);
    if (arr == NULL) {
        if ((*env)->ExceptionCheck(env)) {
            (*env)->ExceptionClear(env);
        }
        return NULL;
    }
    if (jlen > 0 && data != NULL) {
        (*env)->SetByteArrayRegion(env, arr, 0, jlen, (const jbyte*)data);
        if ((*env)->ExceptionCheck(env)) {
            (*env)->ExceptionClear(env);
            (*env)->DeleteLocalRef(env, arr);
            return NULL;
        }
    }
    return arr;
}

static jbyteArray consume_linger_buf(JNIEnv* env, LingerBuf buf) {
    jbyteArray out = bytes_to_jbyte_array(env, buf.ptr, buf.len);
    if (buf.ptr != NULL) {
        linger_free(buf.ptr);
    }
    return out;
}

static char* copy_jbyte_array(JNIEnv* env, jbyteArray arr, size_t* out_len, int* out_failed) {
    *out_len = 0;
    if (out_failed != NULL) {
        *out_failed = 0;
    }
    if (env == NULL || arr == NULL) {
        return NULL;
    }
    jsize jlen = (*env)->GetArrayLength(env, arr);
    if (jlen <= 0) {
        return NULL;
    }
    size_t len = (size_t)jlen;
    char* copy = (char*)malloc(len);
    if (copy == NULL) {
        if (out_failed != NULL) {
            *out_failed = 1;
        }
        return NULL;
    }
    (*env)->GetByteArrayRegion(env, arr, 0, jlen, (jbyte*)copy);
    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionClear(env);
        free(copy);
        if (out_failed != NULL) {
            *out_failed = 1;
        }
        return NULL;
    }
    *out_len = len;
    return copy;
}

static void c_on_event(void* ctx, const char* data, size_t len) {
    uintptr_t bridge_id = (uintptr_t)ctx;
    if (bridge_id == 0 || data == NULL || len == 0) {
        return;
    }

    pthread_mutex_lock(&g_state_mu);
    JavaVM* vm = g_jvm;
    LingerBridgeSlot* slot = find_bridge_slot_locked(bridge_id);
    int has_target = (slot != NULL && slot->on_event_mid != NULL);
    pthread_mutex_unlock(&g_state_mu);

    if (vm == NULL || !has_target) {
        return;
    }

    int did_attach = 0;
    JNIEnv* env = linger_attach_thread(vm, &did_attach);
    if (env == NULL) {
        return;
    }

    pthread_mutex_lock(&g_state_mu);
    slot = find_bridge_slot_locked(bridge_id);
    jobject local_bridge = (slot != NULL && slot->host_bridge != NULL)
        ? (*env)->NewLocalRef(env, slot->host_bridge)
        : NULL;
    jmethodID mid = (slot != NULL) ? slot->on_event_mid : NULL;
    pthread_mutex_unlock(&g_state_mu);

    if (local_bridge != NULL && mid != NULL) {
        jbyteArray payload = bytes_to_jbyte_array(env, data, len);
        if (payload != NULL) {
            (*env)->CallVoidMethod(env, local_bridge, mid, payload);
            if ((*env)->ExceptionCheck(env)) {
                LINGER_LOG_ERR("Unhandled Java exception in HostBridge.onEvent");
                (*env)->ExceptionClear(env);
            }
            (*env)->DeleteLocalRef(env, payload);
        }
        (*env)->DeleteLocalRef(env, local_bridge);
    } else if (local_bridge != NULL) {
        (*env)->DeleteLocalRef(env, local_bridge);
    }

    linger_detach_thread(vm, did_attach);
}

static LingerBuf c_call_host(void* ctx, const char* req, size_t len) {
    uintptr_t bridge_id = (uintptr_t)ctx;
    LingerBuf empty = { NULL, 0 };
    if (bridge_id == 0) {
        return empty;
    }

    pthread_mutex_lock(&g_state_mu);
    JavaVM* vm = g_jvm;
    LingerBridgeSlot* slot = find_bridge_slot_locked(bridge_id);
    int has_target = (slot != NULL && slot->call_host_mid != NULL);
    pthread_mutex_unlock(&g_state_mu);

    if (vm == NULL || !has_target) {
        return empty;
    }

    int did_attach = 0;
    JNIEnv* env = linger_attach_thread(vm, &did_attach);
    if (env == NULL) {
        return empty;
    }

    pthread_mutex_lock(&g_state_mu);
    slot = find_bridge_slot_locked(bridge_id);
    jobject local_bridge = (slot != NULL && slot->host_bridge != NULL)
        ? (*env)->NewLocalRef(env, slot->host_bridge)
        : NULL;
    jmethodID mid = (slot != NULL) ? slot->call_host_mid : NULL;
    pthread_mutex_unlock(&g_state_mu);

    LingerBuf result = { NULL, 0 };
    if (local_bridge != NULL && mid != NULL) {
        jbyteArray req_arr = bytes_to_jbyte_array(env, req, len);
        if (req_arr != NULL) {
            jbyteArray resp_arr = (jbyteArray)(*env)->CallObjectMethod(
                env, local_bridge, mid, req_arr);
            if ((*env)->ExceptionCheck(env)) {
                LINGER_LOG_ERR("Unhandled Java exception in HostBridge.callHost");
                (*env)->ExceptionClear(env);
                resp_arr = NULL;
            }
            (*env)->DeleteLocalRef(env, req_arr);

            if (resp_arr != NULL) {
                size_t resp_len = 0;
                int copy_failed = 0;
                char* resp_copy = copy_jbyte_array(env, resp_arr, &resp_len, &copy_failed);
                (*env)->DeleteLocalRef(env, resp_arr);
                if (!copy_failed && resp_copy != NULL && resp_len > 0) {
                    /* Freed by Go's cHostBridge.CallHost via C.free(). */
                    result.ptr = resp_copy;
                    result.len = resp_len;
                } else {
                    if (copy_failed) {
                        LINGER_LOG_ERR("Failed to copy HostBridge.callHost response bytes");
                    }
                    free(resp_copy);
                }
            }
        }
        (*env)->DeleteLocalRef(env, local_bridge);
    } else if (local_bridge != NULL) {
        (*env)->DeleteLocalRef(env, local_bridge);
    }

    linger_detach_thread(vm, did_attach);
    return result;
}

JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM* vm, void* reserved) {
    (void)reserved;
    pthread_mutex_lock(&g_state_mu);
    g_jvm = vm;
    pthread_mutex_unlock(&g_state_mu);
    return JNI_VERSION_1_6;
}

JNIEXPORT jbyteArray JNICALL
Java_dev_oldwinter_lingerx_core_CoreBridge_nativeStart(
    JNIEnv* env,
    jobject thiz,
    jbyteArray cfg_json,
    jobject host_bridge
) {
    (void)thiz;

    JavaVM* vm = NULL;
    if ((*env)->GetJavaVM(env, &vm) != JNI_OK || vm == NULL) {
        const char* msg = "{\"v\":1,\"ok\":false,\"code\":\"JNI_ERROR\",\"message\":\"GetJavaVM failed\"}";
        return bytes_to_jbyte_array(env, msg, strlen(msg));
    }

    jobject new_bridge = NULL;
    jmethodID new_on_event = NULL;
    jmethodID new_call_host = NULL;
    if (host_bridge != NULL) {
        jclass cls = (*env)->GetObjectClass(env, host_bridge);
        if ((*env)->ExceptionCheck(env) || cls == NULL) {
            if ((*env)->ExceptionCheck(env)) {
                (*env)->ExceptionClear(env);
            }
            if (cls != NULL) {
                (*env)->DeleteLocalRef(env, cls);
            }
            const char* msg = "{\"v\":1,\"ok\":false,\"code\":\"JNI_ERROR\",\"message\":\"HostBridge class lookup failed\"}";
            return bytes_to_jbyte_array(env, msg, strlen(msg));
        }
        new_on_event = (*env)->GetMethodID(env, cls, "onEvent", "([B)V");
        if ((*env)->ExceptionCheck(env) || new_on_event == NULL) {
            if ((*env)->ExceptionCheck(env)) {
                (*env)->ExceptionClear(env);
            }
            (*env)->DeleteLocalRef(env, cls);
            const char* msg = "{\"v\":1,\"ok\":false,\"code\":\"JNI_ERROR\",\"message\":\"HostBridge callback methods missing\"}";
            return bytes_to_jbyte_array(env, msg, strlen(msg));
        }
        new_call_host = (*env)->GetMethodID(env, cls, "callHost", "([B)[B");
        if ((*env)->ExceptionCheck(env) || new_call_host == NULL) {
            if ((*env)->ExceptionCheck(env)) {
                (*env)->ExceptionClear(env);
            }
            (*env)->DeleteLocalRef(env, cls);
            const char* msg = "{\"v\":1,\"ok\":false,\"code\":\"JNI_ERROR\",\"message\":\"HostBridge callback methods missing\"}";
            return bytes_to_jbyte_array(env, msg, strlen(msg));
        }
        (*env)->DeleteLocalRef(env, cls);
        new_bridge = (*env)->NewGlobalRef(env, host_bridge);
        if ((*env)->ExceptionCheck(env) || new_bridge == NULL) {
            if ((*env)->ExceptionCheck(env)) {
                (*env)->ExceptionClear(env);
            }
            if (new_bridge != NULL) {
                (*env)->DeleteGlobalRef(env, new_bridge);
            }
            const char* msg = "{\"v\":1,\"ok\":false,\"code\":\"JNI_OOM\",\"message\":\"NewGlobalRef failed\"}";
            return bytes_to_jbyte_array(env, msg, strlen(msg));
        }
    }

    size_t cfg_len = 0;
    int copy_failed = 0;
    char* cfg_buf = copy_jbyte_array(env, cfg_json, &cfg_len, &copy_failed);
    if (copy_failed) {
        if (new_bridge != NULL) {
            (*env)->DeleteGlobalRef(env, new_bridge);
        }
        const char* msg = "{\"v\":1,\"ok\":false,\"code\":\"JNI_OOM\",\"message\":\"Failed to copy start config bytes\"}";
        return bytes_to_jbyte_array(env, msg, strlen(msg));
    }

    pthread_mutex_lock(&g_lifecycle_mu);

    uintptr_t new_bridge_id = 0;
    pthread_mutex_lock(&g_state_mu);
    g_jvm = vm;
    if (new_bridge != NULL) {
        new_bridge_id = alloc_bridge_slot_locked(new_bridge, new_on_event, new_call_host);
    }
    pthread_mutex_unlock(&g_state_mu);

    if (new_bridge != NULL && new_bridge_id == 0) {
        pthread_mutex_unlock(&g_lifecycle_mu);
        free(cfg_buf);
        (*env)->DeleteGlobalRef(env, new_bridge);
        const char* msg = "{\"v\":1,\"ok\":false,\"code\":\"JNI_ERROR\",\"message\":\"No available HostBridge slot\"}";
        return bytes_to_jbyte_array(env, msg, strlen(msg));
    }

    LingerBuf err_out = { NULL, 0 };
    int32_t rc = linger_start(
        cfg_buf,
        cfg_len,
        (void*)new_bridge_id,
        new_bridge_id != 0 ? c_on_event : NULL,
        new_bridge_id != 0 ? c_call_host : NULL,
        &err_out
    );
    free(cfg_buf);

    if (rc != 0) {
        jobject dropped_bridge = NULL;
        pthread_mutex_lock(&g_state_mu);
        if (new_bridge_id != 0) {
            dropped_bridge = remove_bridge_slot_locked(new_bridge_id);
        }
        pthread_mutex_unlock(&g_state_mu);
        pthread_mutex_unlock(&g_lifecycle_mu);
        if (dropped_bridge != NULL) {
            (*env)->DeleteGlobalRef(env, dropped_bridge);
        }
        if (err_out.ptr != NULL && err_out.len > 0) {
            return consume_linger_buf(env, err_out);
        }
        if (err_out.ptr != NULL) {
            linger_free(err_out.ptr);
        }
        const char* fallback = "{\"v\":1,\"ok\":false,\"code\":\"START_FAILED\",\"message\":\"linger_start failed\"}";
        return bytes_to_jbyte_array(env, fallback, strlen(fallback));
    }

    pthread_mutex_lock(&g_state_mu);
    uintptr_t prev_bridge_id = g_active_bridge_id;
    g_active_bridge_id = new_bridge_id;
    jobject prev_bridge = remove_bridge_slot_locked(prev_bridge_id);
    pthread_mutex_unlock(&g_state_mu);
    pthread_mutex_unlock(&g_lifecycle_mu);

    if (prev_bridge != NULL) {
        (*env)->DeleteGlobalRef(env, prev_bridge);
    }
    if (err_out.ptr != NULL) {
        linger_free(err_out.ptr);
    }
    return NULL;
}

JNIEXPORT jbyteArray JNICALL
Java_dev_oldwinter_lingerx_core_CoreBridge_nativeDispatch(
    JNIEnv* env,
    jobject thiz,
    jbyteArray action_json
) {
    (void)thiz;
    size_t len = 0;
    int copy_failed = 0;
    char* buf = copy_jbyte_array(env, action_json, &len, &copy_failed);
    if (copy_failed) {
        const char* msg = "{\"v\":1,\"ok\":false,\"code\":\"JNI_OOM\",\"message\":\"Failed to copy action bytes\"}";
        return bytes_to_jbyte_array(env, msg, strlen(msg));
    }
    LingerBuf resp = linger_dispatch(buf, len);
    free(buf);
    return consume_linger_buf(env, resp);
}

JNIEXPORT jbyteArray JNICALL
Java_dev_oldwinter_lingerx_core_CoreBridge_nativeSnapshot(
    JNIEnv* env,
    jobject thiz,
    jbyteArray scope_json
) {
    (void)thiz;
    size_t len = 0;
    int copy_failed = 0;
    char* buf = copy_jbyte_array(env, scope_json, &len, &copy_failed);
    if (copy_failed) {
        const char* msg = "{\"v\":1,\"ok\":false,\"code\":\"JNI_OOM\",\"message\":\"Failed to copy snapshot scope bytes\"}";
        return bytes_to_jbyte_array(env, msg, strlen(msg));
    }
    LingerBuf resp = linger_snapshot(buf, len);
    free(buf);
    return consume_linger_buf(env, resp);
}

JNIEXPORT jint JNICALL
Java_dev_oldwinter_lingerx_core_CoreBridge_nativeStop(
    JNIEnv* env,
    jobject thiz
) {
    (void)thiz;
    pthread_mutex_lock(&g_lifecycle_mu);
    int32_t rc = linger_stop();

    pthread_mutex_lock(&g_state_mu);
    uintptr_t old_bridge_id = g_active_bridge_id;
    g_active_bridge_id = 0;
    jobject old_bridge = remove_bridge_slot_locked(old_bridge_id);
    pthread_mutex_unlock(&g_state_mu);
    pthread_mutex_unlock(&g_lifecycle_mu);

    if (old_bridge != NULL) {
        (*env)->DeleteGlobalRef(env, old_bridge);
    }
    return (jint)rc;
}
