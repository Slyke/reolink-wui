const reported = (value: string | undefined) => value && value !== 'unknown' ? value : null;

const gitSha = reported(process.env.APP_GIT_SHA);
const dirty = process.env.APP_GIT_DIRTY;

export const runtimeBuild = {
  version: reported(process.env.APP_VERSION),
  buildHash: reported(process.env.APP_BUILD_HASH) ?? gitSha?.slice(0, 12) ?? null,
  gitSha,
  buildDate: reported(process.env.APP_BUILD_DATE),
  gitDirty: dirty === 'true' ? true : dirty === 'false' ? false : null,
  ciRunId: reported(process.env.APP_CI_RUN_ID)
};
