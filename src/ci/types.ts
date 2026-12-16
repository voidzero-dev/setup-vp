export type RunInstallEntry = {
  cwd?: string;
  args?: Array<string>;
};

export const DISPLAY_NAME = "Vite+";
export const PACKAGE_NAME = "vite-plus";

export type RunInstallInput = null | boolean | RunInstallEntry | Array<RunInstallEntry>;

export type RuntimeEnv = Record<string, string | undefined>;

export type InstallCommand = {
  executable: string;
  sfw: boolean;
};

export enum LockFileType {
  Npm = "npm",
  Pnpm = "pnpm",
  Yarn = "yarn",
  Bun = "bun",
}

export interface LockFileInfo {
  type: LockFileType;
  path: string;
  filename: string;
}

export type ExportVariable = (name: string, value: string | undefined) => void;

export type LogFn = (message: string) => void;
