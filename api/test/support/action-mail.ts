import type { MailPayload } from '../../src/mail/mail.service.js';
import { KeyringService } from '../../src/security/keyring.service.js';
import type { HttpFixture } from './http-fixture.js';

export function fixtureActionLink(text: string, origin: string, path: string, purpose?: string) {
  const links = text.split(/\s+/).filter((part) => part.startsWith('https://'));
  if (links.length !== 1) throw new Error('The fixture action message must contain one link.');
  const url = new URL(links[0]!);
  const token = url.searchParams.get('token');
  if (url.origin !== origin || url.pathname !== path || url.username || url.password || url.hash
    || url.searchParams.size !== (purpose ? 2 : 1) || url.searchParams.get('purpose') !== (purpose ?? null)
    || !token || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error('The fixture action link is invalid.');
  }
  return { url, token };
}

/** Inspect only encrypted messages in the owned test database; never send mail. */
export async function actionMail(fixture: HttpFixture, type: string, path: string, except: string[] = []) {
  const messages = await fixture.database.collection('mail_outbox').find({ type, _id: { $nin: except } }).toArray();
  if (messages.length !== 1) throw new Error('The fixture expected exactly one new action message.');
  const job = messages[0]!;
  const payload = fixture.app.get(KeyringService).open<MailPayload>(job.payload, `mail:${job._id}`);
  const purpose = type === 'email_verify' || type === 'email_change' ? type : undefined;
  return { job, payload, ...fixtureActionLink(payload.text, fixture.settings.origin, path, purpose) };
}
