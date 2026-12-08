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

static pthread_mutex_t g_lifecycle_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t g_state_mu = PTHREAD_MUTEX_INITIALIZER;
static JavaVM* g_jvm = NULL;
static jobject g_host_bridge = NULL;
static jmethodID g_on_event_mid = NULL;
static jmethodID g_call_host_mid = NULL;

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
    (void)ctx;
    if (data == NULL || len == 0) {
        return;
    }

    pthread_mutex_lock(&g_state_mu);
    JavaVM* vm = g_jvm;
    jobject global_bridge = g_host_bridge;
    jmethodID mid = g_on_event_mid;
    pthread_mutex_unlock(&g_state_mu);

    if (vm == NULL || global_bridge == NULL || mid == NULL) {
        return;
    }

    int did_attach = 0;
    JNIEnv* env = linger_attach_thread(vm, &did_attach);
    if (env == NULL) {
        return;
    }

    pthread_mutex_lock(&g_state_mu);
    jobject local_bridge = (g_host_bridge != NULL)
        ? (*env)->NewLocalRef(env, g_host_bridge)
        : NULL;
    mid = g_on_event_mid;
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
    }

    linger_detach_thread(vm, did_attach);
}

static LingerBuf c_call_host(void* ctx, const char* req, size_t len) {
    (void)ctx;
    LingerBuf empty = { NULL, 0 };

    pthread_mutex_lock(&g_state_mu);
    JavaVM* vm = g_jvm;
    jobject global_bridge = g_host_bridge;
    jmethodID mid = g_call_host_mid;
    pthread_mutex_unlock(&g_state_mu);

    if (vm == NULL || global_bridge == NULL || mid == NULL) {
        return empty;
    }

    int did_attach = 0;
    JNIEnv* env = linger_attach_thread(vm, &did_attach);
    if (env == NULL) {
        return empty;
    }

    pthread_mutex_lock(&g_state_mu);
    jobject local_bridge = (g_host_bridge != NULL)
        ? (*env)->NewLocalRef(env, g_host_bridge)
        : NULL;
    mid = g_call_host_mid;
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
        if (cls == NULL) {
            const char* msg = "{\"v\":1,\"ok\":false,\"code\":\"JNI_ERROR\",\"message\":\"HostBridge class lookup failed\"}";
            return bytes_to_jbyte_array(env, msg, strlen(msg));
        }
        new_on_event = (*env)->GetMethodID(env, cls, "onEvent", "([B)V");
        new_call_host = (*env)->GetMethodID(env, cls, "callHost", "([B)[B");
        (*env)->DeleteLocalRef(env, cls);
        if ((*env)->ExceptionCheck(env) || new_on_event == NULL || new_call_host == NULL) {
            if ((*env)->ExceptionCheck(env)) {
                (*env)->ExceptionClear(env);
            }
            const char* msg = "{\"v\":1,\"ok\":false,\"code\":\"JNI_ERROR\",\"message\":\"HostBridge callback methods missing\"}";
            return bytes_to_jbyte_array(env, msg, strlen(msg));
        }
        new_bridge = (*env)->NewGlobalRef(env, host_bridge);
        if (new_bridge == NULL) {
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

    pthread_mutex_lock(&g_state_mu);
    jobject prev_bridge = g_host_bridge;
    jmethodID prev_on_event = g_on_event_mid;
    jmethodID prev_call_host = g_call_host_mid;
    g_jvm = vm;
    g_host_bridge = new_bridge;
    g_on_event_mid = new_on_event;
    g_call_host_mid = new_call_host;
    pthread_mutex_unlock(&g_state_mu);

    LingerBuf err_out = { NULL, 0 };
    int32_t rc = linger_start(
        cfg_buf,
        cfg_len,
        NULL,
        new_bridge != NULL ? c_on_event : NULL,
        new_bridge != NULL ? c_call_host : NULL,
        &err_out
    );
    free(cfg_buf);

    if (rc != 0) {
        pthread_mutex_lock(&g_state_mu);
        g_host_bridge = prev_bridge;
        g_on_event_mid = prev_on_event;
        g_call_host_mid = prev_call_host;
        pthread_mutex_unlock(&g_state_mu);
        pthread_mutex_unlock(&g_lifecycle_mu);
        if (new_bridge != NULL) {
            (*env)->DeleteGlobalRef(env, new_bridge);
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
    jobject old_bridge = g_host_bridge;
    g_host_bridge = NULL;
    g_on_event_mid = NULL;
    g_call_host_mid = NULL;
    pthread_mutex_unlock(&g_state_mu);
    pthread_mutex_unlock(&g_lifecycle_mu);

    if (old_bridge != NULL) {
        (*env)->DeleteGlobalRef(env, old_bridge);
    }
    return (jint)rc;
}
