package dev.oldwinter.lingerx.core

import android.content.Context
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_WEAK
import androidx.biometric.BiometricManager.Authenticators.DEVICE_CREDENTIAL
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import dev.oldwinter.lingerx.R

/**
 * App Lock glue around androidx BiometricPrompt. The Go core owns the lock state
 * (`core.biometric_locked`: set on cold start and on suspend when
 * `prefs.biometric_lock` is on); this only authenticates the user.
 */
object BiometricLock {
    /** Weak biometrics or the device PIN/pattern/password; valid on API 26+. */
    private const val AUTHENTICATORS = BIOMETRIC_WEAK or DEVICE_CREDENTIAL

    fun isAvailable(context: Context): Boolean =
        BiometricManager.from(context).canAuthenticate(AUTHENTICATORS) == BiometricManager.BIOMETRIC_SUCCESS

    /**
     * Shows the system unlock prompt. [onResult] is true only on successful
     * authentication; cancellation and errors keep the app locked (fail closed).
     * Non-cancellation errors (lockout, hardware unavailable, missing screen lock)
     * are surfaced via [onError] so the lock screen can show inline guidance.
     */
    fun prompt(
        activity: FragmentActivity,
        title: String,
        subtitle: String,
        onError: ((String) -> Unit)? = null,
        onResult: (Boolean) -> Unit,
    ): BiometricPrompt? {
        if (!isAvailable(activity)) {
            onError?.invoke(activity.getString(R.string.settings_lock_unavailable_error))
            onResult(false)
            return null
        }
        val prompt = BiometricPrompt(
            activity,
            ContextCompat.getMainExecutor(activity),
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    onResult(true)
                }

                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    val userCanceled = errorCode == BiometricPrompt.ERROR_USER_CANCELED ||
                        errorCode == BiometricPrompt.ERROR_CANCELED ||
                        errorCode == BiometricPrompt.ERROR_NEGATIVE_BUTTON
                    if (!userCanceled) {
                        val fallback = when (errorCode) {
                            BiometricPrompt.ERROR_LOCKOUT,
                            BiometricPrompt.ERROR_LOCKOUT_PERMANENT,
                            -> activity.getString(R.string.settings_lock_error_lockout)

                            BiometricPrompt.ERROR_HW_UNAVAILABLE,
                            BiometricPrompt.ERROR_HW_NOT_PRESENT,
                            -> activity.getString(R.string.settings_lock_error_hw_unavailable)

                            else -> activity.getString(R.string.settings_lock_unavailable_error)
                        }
                        val message = errString.toString().trim().ifBlank { fallback }
                        onError?.invoke(message)
                    }
                    onResult(false)
                }
            },
        )
        return runCatching {
            prompt.authenticate(
                BiometricPrompt.PromptInfo.Builder()
                    .setTitle(title)
                    .setSubtitle(subtitle)
                    .setAllowedAuthenticators(AUTHENTICATORS)
                    .build(),
            )
            prompt
        }.getOrElse { err ->
            val msg = err.message?.trim()?.takeIf { it.isNotEmpty() }
                ?: activity.getString(R.string.settings_lock_unavailable_error)
            onError?.invoke(msg)
            onResult(false)
            null
        }
    }
}
