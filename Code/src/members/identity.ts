// Identity check providers. Launch uses the manual path (ID photo + selfie + reviewer).
// DigiLocker plugs in here once the Requester application is approved (PDF p4). Until then the
// demo uses a MOCK that behaves the same way but contacts nobody, and records its own method
// ('digilocker_mock') so those members can be found and re-verified at launch.
// No provider ever approves anyone by itself: a reviewer still decides.
import { randomUUID } from 'node:crypto';

export interface IdentityResult {
  method: 'digilocker_mock' | 'digilocker';
  name: string;
  birthYear?: number;
  docType: string;          // type only, never the number
  providerRef: string;      // the provider's transaction reference
}

export interface IdentityProvider {
  /** The real DigiLocker is a consent redirect; it will return a link here instead of an inline result. */
  verify(input: { fullName: string; birthYear?: number }): Promise<IdentityResult>;
}

export const mockDigiLocker: IdentityProvider = {
  async verify({ fullName, birthYear }) {
    return { method: 'digilocker_mock', name: fullName, birthYear, docType: 'aadhaar_via_digilocker', providerRef: `DEMO-${randomUUID().slice(0, 8)}` };
  },
};

let provider: IdentityProvider = mockDigiLocker;
export const identityProvider = () => provider;
export function setIdentityProvider(p: IdentityProvider): void { provider = p; }
