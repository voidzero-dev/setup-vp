// Types for step.runner(), from the step.runner() reference in the Cloudflare
// CI docs. @cloudflare/workers-types does not include step.runner() yet.
declare module "cloudflare:workers" {
  export interface RunnerOutput {
    store: string;
    version: number;
    path: string;
    hash: string;
    expiresAt: number;
    data: Record<string, string | number | boolean | null>;
  }
  export type RunnerImage =
    | "cloudflare/debian-trixie"
    | "workflows/node"
    | "workflows/python"
    | { repository: string; digest: string };
  export type RunnerInstanceSize =
    | "lite"
    | "basic"
    | "standard-1"
    | "standard-2"
    | "standard-3"
    | "standard-4";
  export interface RunnerOptions<
    O extends Record<string, string> = Record<string, string>,
    AllowFailure extends boolean = false,
  > {
    command: string;
    inputs?: Array<RunnerOutput | null | undefined>;
    outputs?: O;
    env?: Record<string, string>;
    image?: RunnerImage;
    instanceSize?: RunnerInstanceSize;
    allowFailure?: AllowFailure;
    cache?: boolean | { key?: string };
    globalOutbound?: Fetcher;
  }
  export interface RunnerResult<
    O extends Record<string, string> = Record<string, string>,
    AllowFailure extends boolean = false,
  > {
    exitCode: number;
    logs: { data: string; truncated: boolean };
    outputs: {
      [K in keyof O]: AllowFailure extends false ? RunnerOutput : RunnerOutput | null;
    };
    cached?: true;
  }
  export interface WorkflowStep {
    runner<
      O extends Record<string, string> = Record<string, string>,
      AllowFailure extends boolean = false,
    >(
      name: string,
      options: RunnerOptions<O, AllowFailure>,
    ): Promise<RunnerResult<O, AllowFailure>>;
    runner<
      O extends Record<string, string> = Record<string, string>,
      AllowFailure extends boolean = false,
    >(
      name: string,
      config: WorkflowStepConfig,
      options: RunnerOptions<O, AllowFailure>,
    ): Promise<RunnerResult<O, AllowFailure>>;
  }
}
export {};
