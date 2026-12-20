import appJson from '../app.json';

/** 唯一版本来源是 app.json;发布新版只改那一处。 */
export const APP_VERSION: string = appJson.expo.version;

/** 构建时由发布脚本注入的提交短哈希(EXPO_PUBLIC_BUILD_SHA);本地开发没有就不显示。 */
export const BUILD_SHA: string | undefined =
  process.env.EXPO_PUBLIC_BUILD_SHA?.trim().slice(0, 7) || undefined;
