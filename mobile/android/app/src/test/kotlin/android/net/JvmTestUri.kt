package android.net

import android.os.Parcel

/**
 * JVM-only test double for [Uri] so Media3 [androidx.media3.datasource.DataSpec] and
 * [dev.oldwinter.lingerx.core.WorldRadioHttpDataSource] can be exercised end-to-end under
 * plain JUnit 4 without Robolectric.
 */
internal class JvmTestUri private constructor() : Uri() {
    @JvmField
    var raw: String = ""

    override fun isHierarchical(): Boolean = true
    override fun isRelative(): Boolean = false
    override fun getScheme(): String? = raw.substringBefore("://", missingDelimiterValue = "").ifEmpty { null }
    override fun getSchemeSpecificPart(): String = raw.substringAfter(":", missingDelimiterValue = "")
    override fun getEncodedSchemeSpecificPart(): String = getSchemeSpecificPart()
    override fun getAuthority(): String? = raw.substringAfter("://", missingDelimiterValue = "").substringBefore('/').ifEmpty { null }
    override fun getEncodedAuthority(): String? = getAuthority()
    override fun getUserInfo(): String? = null
    override fun getEncodedUserInfo(): String? = null
    override fun getHost(): String? = getAuthority()?.substringBefore(':')
    override fun getPort(): Int = -1
    override fun getPath(): String? {
        val afterAuth = raw.substringAfter("://", missingDelimiterValue = "")
        val slash = afterAuth.indexOf('/')
        return if (slash >= 0) afterAuth.substring(slash).substringBefore('?').substringBefore('#') else ""
    }
    override fun getEncodedPath(): String? = getPath()
    override fun getQuery(): String? = raw.substringAfter('?', missingDelimiterValue = "").substringBefore('#').ifEmpty { null }
    override fun getEncodedQuery(): String? = getQuery()
    override fun getFragment(): String? = raw.substringAfter('#', missingDelimiterValue = "").ifEmpty { null }
    override fun getEncodedFragment(): String? = getFragment()
    override fun getPathSegments(): MutableList<String> =
        getPath().orEmpty().split('/').filter { it.isNotEmpty() }.toMutableList()
    override fun getLastPathSegment(): String? = getPathSegments().lastOrNull()
    override fun buildUpon(): Builder = throw UnsupportedOperationException("Not needed in JVM tests")
    override fun describeContents(): Int = 0
    override fun writeToParcel(dest: Parcel, flags: Int) {}
    override fun toString(): String = raw
    override fun equals(other: Any?): Boolean = other is Uri && other.toString() == raw
    override fun hashCode(): Int = raw.hashCode()

    companion object {
        private val unsafeAndAllocate: Pair<Any, java.lang.reflect.Method> by lazy {
            val unsafeClass = Class.forName("sun.misc.Unsafe")
            val field = unsafeClass.getDeclaredField("theUnsafe")
            field.isAccessible = true
            val unsafeInstance = checkNotNull(field.get(null)) { "sun.misc.Unsafe.theUnsafe was null" }
            val allocateMethod = unsafeClass.getMethod("allocateInstance", Class::class.java)
            unsafeInstance to allocateMethod
        }

        fun of(url: String): Uri {
            val (unsafe, allocate) = unsafeAndAllocate
            val instance = allocate.invoke(unsafe, JvmTestUri::class.java) as JvmTestUri
            instance.raw = url
            return instance
        }

        fun emptyBundle(): android.os.Bundle {
            val (unsafe, allocate) = unsafeAndAllocate
            return allocate.invoke(unsafe, android.os.Bundle::class.java) as android.os.Bundle
        }
    }
}
