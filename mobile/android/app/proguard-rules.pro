# Preserve JNI entrypoints and callback methods invoked from lingercore_jni.c.
-keepclasseswithmembers class dev.oldwinter.lingerx.core.CoreBridge {
    native <methods>;
}

-keep class dev.oldwinter.lingerx.core.HostBridge {
    public void onEvent(byte[]);
    public byte[] callHost(byte[]);
}

# Preserve kotlinx.serialization generated serializers for corebridge DTOs.
-keepattributes *Annotation*, InnerClasses
-dontnote kotlinx.serialization.AnnotationsKt
-keepclassmembers class kotlinx.serialization.json.** {
    *** Companion;
}
-keepclasseswithmembers class kotlinx.serialization.json.** {
    kotlinx.serialization.KSerializer serializer(...);
}
-keep,includedescriptorclasses class dev.oldwinter.lingerx.core.**$$serializer { *; }
-keepclassmembers class dev.oldwinter.lingerx.core.** {
    *** Companion;
}
-keepclasseswithmembers class dev.oldwinter.lingerx.core.** {
    kotlinx.serialization.KSerializer serializer(...);
}

# Preserve kotlinx.serialization serializers for on-device chat/settings models.
-keep,includedescriptorclasses class dev.oldwinter.lingerx.ondevice.**$$serializer { *; }
-keepclassmembers class dev.oldwinter.lingerx.ondevice.** {
    *** Companion;
}
-keepclasseswithmembers class dev.oldwinter.lingerx.ondevice.** {
    kotlinx.serialization.KSerializer serializer(...);
}

# Preserve LiteRT-LM JNI entrypoints, callbacks, and OpenApiTool hooks across R8 minification.
-keep class com.google.ai.edge.litertlm.** { *; }
-dontwarn com.google.ai.edge.litertlm.**

# Preserve Linger Fast GGML JNI entrypoints and callback methods invoked from liblinger_infer_jni.so.
-keep class dev.oldwinter.lingerx.ondevice.nativebridge.LingerInferNative {
    public static native <methods>;
}
-keep interface dev.oldwinter.lingerx.ondevice.nativebridge.LingerInferNative$Callbacks {
    public void onTextChunk(java.lang.String);
    public void onThoughtChunk(java.lang.String);
    public void onHudSample(java.lang.String);
}
-keep class * implements dev.oldwinter.lingerx.ondevice.nativebridge.LingerInferNative$Callbacks {
    public void onTextChunk(java.lang.String);
    public void onThoughtChunk(java.lang.String);
    public void onHudSample(java.lang.String);
}
