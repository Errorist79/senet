import type { Page } from 'puppeteer-core';

/**
 * What the checks do in a browser more than once.
 *
 * Each check drives the built application as a person does. They share two
 * parts: the authenticator that answers a passkey prompt, and the reader of a
 * result panel. A change to either part changes every check at once.
 */

/** What a result panel shows, as a person reads it. */
export interface PanelText {
  readonly title: string;
  readonly advice: string;
  readonly values: Record<string, string>;
}

/**
 * Read the result in one panel, or nothing when the panel shows none.
 *
 * A row shows a shortened identifier and keeps the whole one beside it, so the
 * reader takes the whole one when the row carries it.
 */
export async function readPanel(page: Page, panelId: string): Promise<PanelText | null> {
  return page.evaluate((id: string) => {
    const box = document.querySelector(`#${id} .result`);
    if (box === null) return null;
    const values: Record<string, string> = {};
    for (const row of Array.from(box.querySelectorAll('.detail'))) {
      const label = row.querySelector('.detail-label')?.textContent ?? '';
      const shown = row.querySelector('.detail-value');
      const value =
        shown instanceof HTMLElement ? (shown.dataset['full'] ?? shown.textContent ?? '') : '';
      if (label !== '') values[label] = value;
    }
    return {
      title: box.querySelector('.result-title')?.textContent ?? '',
      advice: box.querySelector('.result-advice')?.textContent ?? '',
      values,
    };
  }, panelId);
}

/**
 * Attach a virtual authenticator that answers every passkey prompt.
 *
 * It is a platform authenticator that holds a resident key and reports the user
 * as verified, which is what the authenticator of a phone reports. It answers
 * with no person present, so a check that meets several prompts in one step
 * runs through all of them.
 *
 * @returns the identifier that the browser gave the authenticator
 */
export async function addPasskeyAuthenticator(page: Page): Promise<string> {
  const session = await page.createCDPSession();
  await session.send('WebAuthn.enable');
  const { authenticatorId } = await session.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return authenticatorId;
}
