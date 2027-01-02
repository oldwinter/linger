export interface BootstrapBrowserAppOptions<TApp> {
  readonly onError: (error: unknown) => void;
  readonly onLanguageReady?: () => unknown;
  readonly prepareApp: () => TApp | Promise<TApp>;
  readonly renderApp: (app: TApp) => void;
  readonly restoreLanguage: () => Promise<unknown>;
}

/**
 * Starts language catalog restoration and app/router bootstrap in parallel so
 * `/v0/session` and route loaders begin immediately, while waiting for language
 * restoration before committing the first React render (preventing FOUC).
 */
export async function bootstrapBrowserApp<TApp>({
  onError,
  onLanguageReady,
  prepareApp,
  renderApp,
  restoreLanguage,
}: BootstrapBrowserAppOptions<TApp>): Promise<void> {
  let languageReady: Promise<unknown>;
  try {
    languageReady = Promise.resolve(restoreLanguage());
  } catch {
    languageReady = Promise.resolve();
  }
  languageReady = languageReady.catch(() => undefined);

  let appPromise: Promise<TApp>;
  try {
    appPromise = Promise.resolve(prepareApp());
  } catch (error) {
    appPromise = Promise.reject(error);
  }
  // Suppress unhandled rejection if app bootstrap fails while language is loading.
  void appPromise.catch(() => undefined);

  await languageReady;
  if (onLanguageReady) {
    try {
      void Promise.resolve(onLanguageReady()).catch(() => undefined);
    } catch {
      // Never let a failing desktop language hook abort initial app mount.
    }
  }

  try {
    const app = await appPromise;
    renderApp(app);
  } catch (error) {
    onError(error);
  }
}
