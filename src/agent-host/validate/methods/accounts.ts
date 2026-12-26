import {
  COCKPIT_PLATFORMS,
  isCockpitAccountId,
  type CockpitPlatform,
} from '@shared/cockpit-accounts'
import { invalidParams } from '../../errors'
import { fields, ID_CHARS, optionalFlag, string, type Fields } from '../fields'
import type { ValidatorsOf } from './types'

function cockpitPlatform(value: unknown): CockpitPlatform {
  const platform = COCKPIT_PLATFORMS.find((platform) => platform === value)
  if (platform === undefined)
    throw invalidParams('platform must be codex, antigravity, claude or grok')
  return platform
}

function cockpitAccountId(o: Fields): string {
  const id = string(o, 'accountId', ID_CHARS)
  if (!isCockpitAccountId(id))
    throw invalidParams('accountId must be a valid Cockpit Tools account ID')
  return id
}

function cockpitCreditId(o: Fields, key: 'creditId' | 'requestId'): string {
  const id = string(o, key, ID_CHARS)
  // eslint-disable-next-line no-control-regex
  if (id !== id.trim() || /[\x00-\x1f\x7f]/.test(id))
    throw invalidParams(`${key} must be trimmed and contain no ASCII control characters`)
  return id
}

export function accountValidators(): ValidatorsOf<'quosparr' | 'cockpit.accounts'> {
  return {
    'quosparr.read': (params) => {
      const o = fields(params)
      const refresh = optionalFlag(o, 'refresh')
      const { provider } = o
      if (
        provider !== undefined &&
        provider !== 'codex' &&
        provider !== 'gemini' &&
        provider !== 'grok' &&
        provider !== 'claude'
      ) {
        throw invalidParams('provider must be codex, gemini, grok or claude')
      }
      return {
        ...(refresh === undefined ? {} : { refresh }),
        ...(provider === undefined ? {} : { provider }),
      }
    },
    'cockpit.accounts.read': (params) => {
      const o = fields(params)
      const refresh = optionalFlag(o, 'refresh')
      return {
        ...(o.platform === undefined ? {} : { platform: cockpitPlatform(o.platform) }),
        ...(o.accountId === undefined ? {} : { accountId: cockpitAccountId(o) }),
        ...(refresh === undefined ? {} : { refresh }),
      }
    },
    'cockpit.accounts.analytics': (params) => {
      const { days, platform } = fields(params)
      if (days !== undefined && days !== 7 && days !== 30 && days !== 60) {
        throw invalidParams('days must be 7, 30 or 60')
      }
      return {
        ...(days === undefined ? {} : { days }),
        ...(platform === undefined
          ? {}
          : { platform: platform === 'all' ? platform : cockpitPlatform(platform) }),
      }
    },
    'cockpit.accounts.switch': (params) => {
      const o = fields(params)
      return { platform: cockpitPlatform(o.platform), accountId: cockpitAccountId(o) }
    },
    'cockpit.accounts.redeemResetCredit': (params) => {
      const o = fields(params)
      if (o.platform !== 'codex') throw invalidParams('platform must be codex')
      return {
        platform: o.platform,
        accountId: cockpitAccountId(o),
        creditId: cockpitCreditId(o, 'creditId'),
        requestId: cockpitCreditId(o, 'requestId'),
      }
    },
  }
}
