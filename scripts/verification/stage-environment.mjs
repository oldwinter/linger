export function configureStageEnvironment(name, env) {
  if (name === "static" && env.CHECK_FILES_BATCH_SIZE == null)
    return { ...env, CHECK_FILES_BATCH_SIZE: "160" };
  return env;
}
