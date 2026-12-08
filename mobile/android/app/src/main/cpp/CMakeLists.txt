cmake_minimum_required(VERSION 3.22.1)
project(lingercore_jni LANGUAGES C)

set(LINGERCORE_SO "${CMAKE_CURRENT_SOURCE_DIR}/../jniLibs/${ANDROID_ABI}/liblingercore.so")
set(LINGERCORE_INCLUDE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/include")

if(NOT EXISTS "${LINGERCORE_SO}")
    message(FATAL_ERROR
        "Missing prebuilt Go core library: ${LINGERCORE_SO}. "
        "Run ./mobile/scripts/build-android-core.sh ${ANDROID_ABI} first.")
endif()

if(NOT EXISTS "${LINGERCORE_INCLUDE_DIR}/liblingercore.h")
    message(FATAL_ERROR
        "Missing generated cgo header: ${LINGERCORE_INCLUDE_DIR}/liblingercore.h. "
        "Run ./mobile/scripts/build-android-core.sh ${ANDROID_ABI} first.")
endif()

add_library(lingercore SHARED IMPORTED)
set_target_properties(lingercore PROPERTIES
    IMPORTED_LOCATION "${LINGERCORE_SO}"
)

add_library(lingercore_jni SHARED
    lingercore_jni.c
)

target_include_directories(lingercore_jni PRIVATE
    "${LINGERCORE_INCLUDE_DIR}"
)

target_compile_options(lingercore_jni PRIVATE
    -std=c11
    -Wall
    -Wextra
    -Werror
    -fvisibility=hidden
)

# Enforce 16 KB ELF segment alignment for Android 15/16 devices.
target_link_options(lingercore_jni PRIVATE
    -Wl,-z,max-page-size=16384
)

find_library(log-lib log)

target_link_libraries(lingercore_jni PRIVATE
    lingercore
    "${log-lib}"
)
