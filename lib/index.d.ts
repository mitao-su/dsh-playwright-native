import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
export declare const name = "playwright-native";
export declare const inject: string[];
export interface Config {
    /** Base command (argv[0]) forwarded to the shell; default `playwright`. */
    command: string;
    /** Default per-run timeout for the foreground call, in milliseconds. */
    timeoutMs: number;
}
export declare const Config: z<Schemastery.ObjectS<{
    command: z<string, string>;
    timeoutMs: z<number, number>;
}>, Schemastery.ObjectT<{
    command: z<string, string>;
    timeoutMs: z<number, number>;
}>>;
export declare function apply(ctx: Context, config: Config): void;
