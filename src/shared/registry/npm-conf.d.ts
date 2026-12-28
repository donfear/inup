/** @pnpm/npm-conf ships no types: the part of it that registry-config.ts uses. */
declare module '@pnpm/npm-conf' {
  interface ConfigChain {
    /** Every key with the value that wins. */
    readonly snapshot: Record<string, unknown>
    /** The layers, strongest first. Each one inherits the keys of the layers below it. */
    readonly list: Record<string, unknown>[]
  }

  export default function npmConf(options: Record<string, string>): {
    config: ConfigChain
    /** One message per file that was dropped because it could not be read or parsed. */
    warnings: string[]
  }
}
