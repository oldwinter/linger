package dev.oldwinter.lingerx.core

import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_WEAK
import androidx.biometric.BiometricManager.Authenticators.DEVICE_CREDENTIAL
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import dev.oldwinter.lingerx.R

/**
 * App Lock glue around androidx BiometricPrompt (and explicit KeyguardManager
 * ConfirmDeviceCredential on API 26–28). The Go core owns the lock state
 * (`core.biometric_locked`: set on cold start and on suspend when
 * `prefs.biometric_lock` is on); this only authenticates the user.
 */
object BiometricLock {
    /** Weak biometrics or the device PIN/pattern/password; valid on API 26+. */
    private const val AUTHENTICATORS = BIOMETRIC_WEAK or DEVICE_CREDENTIAL

    fun isAvailable(context: Context): Boolean =
        BiometricManager.from(context).canAuthenticate(AUTHENTICATORS) == BiometricManager.BIOMETRIC_SUCCESS ||
            (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q && isDeviceSecure(context))

    /** True when biometric hardware is enrolled and ready for an in-process BIOMETRIC_WEAK prompt. */
    fun canUseBiometricOnly(context: Context): Boolean =
        BiometricManager.from(context).canAuthenticate(BIOMETRIC_WEAK) == BiometricManager.BIOMETRIC_SUCCESS

    /** True when the device has a secure PIN, pattern, or password screen lock configured. */
    fun isDeviceSecure(context: Context): Boolean =
        runCatching {
            (context.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager)?.isDeviceSecure == true
        }.getOrDefault(false)

    /**
     * Builds the system ConfirmDeviceCredential intent used on API 26–28 when confirming
     * device PIN/pattern/password explicitly via an ActivityResult contract.
     */
    @Suppress("DEPRECATION")
    fun createDeviceCredentialIntent(
        context: Context,
        title: String,
        subtitle: String,
    ): Intent? {
        val km = context.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager ?: return null
        if (!runCatching { km.isDeviceSecure }.getOrDefault(false)) return null
        return runCatching { km.createConfirmDeviceCredentialIntent(title, subtitle) }.getOrNull()
    }

    /**
     * Shows the system unlock prompt. [onResult] delivers `(succeeded, negativeButtonPressed)`
     * where `succeeded` is true ONLY on successful authentication; cancellation and errors
     * keep the app locked (fail closed).
     *
     * On API 26–28, callers pass `allowDeviceCredential = false` so `BiometricPrompt` runs
     * strictly in-process with `BIOMETRIC_WEAK` (never launching an untracked credential
     * Activity), and device-passcode fallback is launched explicitly via
     * [createDeviceCredentialIntent].
     */
    fun prompt(
        activity: FragmentActivity,
        title: String,
        subtitle: String,
        allowDeviceCredential: Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q,
        negativeButtonText: String? = null,
        onError: ((String) -> Unit)? = null,
        onResult: (succeeded: Boolean, negativeButtonPressed: Boolean) -> Unit,
    ): BiometricPrompt? {
        val canRun = if (allowDeviceCredential) isAvailable(activity) else canUseBiometricOnly(activity)
        if (!canRun) {
            onError?.invoke(activity.getString(R.string.settings_lock_unavailable_error))
            onResult(false, false)
            return null
        }
        val prompt = BiometricPrompt(
            activity,
            ContextCompat.getMainExecutor(activity),
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    onResult(true, false)
                }

                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    val negativePressed = errorCode == BiometricPrompt.ERROR_NEGATIVE_BUTTON
                    val userCanceled = errorCode == BiometricPrompt.ERROR_USER_CANCELED ||
                        errorCode == BiometricPrompt.ERROR_CANCELED ||
                        negativePressed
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
                    onResult(false, negativePressed)
                }
            },
        )
        return runCatching {
            val builder = BiometricPrompt.PromptInfo.Builder()
                .setTitle(title)
                .setSubtitle(subtitle)
            if (allowDeviceCredential) {
                builder.setAllowedAuthenticators(AUTHENTICATORS)
            } else {
                val negLabel = negativeButtonText?.trim()?.takeIf { it.isNotEmpty() }
                    ?: activity.getString(android.R.string.cancel)
                builder.setAllowedAuthenticators(BIOMETRIC_WEAK)
                builder.setNegativeButtonText(negLabel)
            }
            prompt.authenticate(builder.build())
            prompt
        }.getOrElse { err ->
            val msg = err.message?.trim()?.takeIf { it.isNotEmpty() }
                ?: activity.getString(R.string.settings_lock_unavailable_error)
            onError?.invoke(msg)
            onResult(false, false)
            null
        }
    }
}
