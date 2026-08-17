/**
 * dsh-orchestrate invariant companion（官方 test-invariants 机制要求）。
 * M1 无独立运行时不变量。
 * @module dsh-orchestrate/invariant
 */

/* jscpd:ignore-start */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = 'dsh-orchestrate'

/** Cordis companion plugin name. */
export const name = 'orchestrate-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/** No runtime invariant in M1. */
const install: InvariantInstaller = () => {}

export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
/* jscpd:ignore-end */
