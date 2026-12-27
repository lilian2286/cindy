import { CINDY_OFFICIAL_MODEL_PROVIDER_ENABLED } from '../../../shared/officialModelProvider';

export type BillingSettingsIdentity = {
  mode: 'signed-out' | 'local' | 'cloud';
  membershipKind: 'personal' | 'org' | null;
};

export function canAccessBillingSettings(identity: BillingSettingsIdentity): boolean {
  return (
    CINDY_OFFICIAL_MODEL_PROVIDER_ENABLED &&
    identity.mode === 'cloud' &&
    identity.membershipKind === 'personal'
  );
}
