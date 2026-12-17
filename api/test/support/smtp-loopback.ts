import { createServer, type Socket } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { createSecureContext, createServer as createTlsServer, TLSSocket } from 'node:tls';

interface SecureReceiver {
  mode: 'starttls_required' | 'implicit_tls';
  key: Buffer;
  cert: Buffer;
  auth: { user: string; pass: string };
}

/** Disposable SMTP receiver. Capture a text body only for an explicitly selected test envelope. */
export async function openSmtpReceiver(tls?: SecureReceiver) {
  const control = { advertisedSize: 0, senderReply: '250 ok', recipientReply: 250, finalDataReply: 250 as 250 | 451 | 554 | '550 5.4.5' | '550 5.7.26' | 'disconnect', greet: true, holdNextReply: false, captureAddress: '',
    requireAuthAt: 'MAIL' as 'MAIL' | 'RCPT' | 'DATA' };
  const observed = { connections: 0, greetings: 0, tlsUpgrades: 0, secureGreetings: 0, authAttempts: 0, authentications: 0,
    plaintextAuthAttempts: 0, envelopes: 0, recipients: 0, dataSubmissions: 0, quits: 0, messageIds: [] as string[] };
  const context = tls?.mode === 'starttls_required' ? createSecureContext({ key: tls.key, cert: tls.cert }) : undefined;
  const sockets = new Set<Socket>();
  let held: Socket | undefined;
  let captured: { encoding: string; body: string } | undefined;
  function receive(socket: Socket) {
    socket.on('error', () => socket.destroy());
    socket.on('close', () => { if (held === socket) held = undefined; });
    if (control.greet) socket.write('220 localhost ESMTP\r\n');
    const decoder = new StringDecoder('utf8');
    let authenticated = false;
    let pending = '';
    let inData = false;
    let headers = false;
    let messageId = '';
    let capture = false;
    let encoding = '';
    let body: string[] = [];
    function line(value: string) {
      if (inData) {
        if (value === '.') {
          inData = false;
          observed.dataSubmissions++;
          if (control.finalDataReply !== 250 && control.finalDataReply !== 'disconnect') {
            body = [];
            socket.write(`${control.finalDataReply} message refused\r\n`);
            return;
          }
          observed.messageIds.push(messageId);
          if (capture) captured = { encoding, body: body.join('\r\n') };
          body = [];
          if (control.finalDataReply === 'disconnect') socket.destroy();
          else if (control.holdNextReply) { control.holdNextReply = false; held = socket; }
          else socket.write('250 queued\r\n');
        } else if (headers) {
          if (value === '') headers = false;
          else if (/^Message-ID:/i.test(value)) messageId = value.slice('Message-ID:'.length).trim();
          else if (/^Content-Transfer-Encoding:/i.test(value)) encoding = value.slice('Content-Transfer-Encoding:'.length).trim().toLowerCase();
        } else if (capture) body.push(value.startsWith('..') ? value.slice(1) : value);
        return;
      }
      const command = value.split(' ', 1)[0].toUpperCase();
      if (tls && !authenticated && command === control.requireAuthAt) {
        socket.write('530 5.7.0 Authentication required\r\n');
        return;
      }
      switch (command) {
        case 'EHLO':
        case 'HELO':
          observed.greetings++;
          if (socket instanceof TLSSocket) observed.secureGreetings++;
          if (tls && socket instanceof TLSSocket) socket.write('250-localhost\r\n250 AUTH PLAIN\r\n');
          else if (context) socket.write('250-localhost\r\n250 STARTTLS\r\n');
          else if (control.advertisedSize > 0) socket.write(`250-localhost\r\n250 SIZE ${control.advertisedSize}\r\n`);
          else socket.write('250 localhost\r\n');
          break;
        case 'STARTTLS':
          if (!context || socket instanceof TLSSocket) { socket.write('502 unavailable\r\n'); break; }
          observed.tlsUpgrades++;
          socket.removeListener('data', read);
          socket.write('220 ready for TLS\r\n');
          socket = new TLSSocket(socket, { isServer: true, secureContext: context });
          socket.on('error', () => socket.destroy());
          socket.on('data', read);
          break;
        case 'AUTH':
          observed.authAttempts++;
          if (!(socket instanceof TLSSocket)) observed.plaintextAuthAttempts++;
          if (tls && socket instanceof TLSSocket && value === 'AUTH PLAIN ' + Buffer.from('\0' + tls.auth.user + '\0' + tls.auth.pass).toString('base64')) {
            authenticated = true;
            observed.authentications++;
            socket.write('235 authenticated\r\n');
          } else socket.write('535 authentication rejected\r\n');
          break;
        case 'MAIL':
          observed.envelopes++;
          capture = false;
          socket.write(control.senderReply + '\r\n');
          break;
        case 'RCPT':
          observed.recipients++;
          capture = control.captureAddress !== '' && value === `RCPT TO:<${control.captureAddress}>`;
          socket.write(`${control.recipientReply} recipient\r\n`);
          break;
        case 'DATA':
          inData = true;
          headers = true;
          messageId = '';
          encoding = '';
          body = [];
          socket.write('354 send message\r\n');
          break;
        case 'RSET':
          socket.write('250 ok\r\n');
          break;
        case 'QUIT':
          observed.quits++;
          socket.end('221 bye\r\n');
          break;
        default:
          socket.write('502 unsupported\r\n');
      }
    }
    function read(chunk: Buffer) {
      pending += decoder.write(chunk);
      let end: number;
      while ((end = pending.indexOf('\r\n')) !== -1) {
        const command = pending.slice(0, end);
        pending = pending.slice(end + 2);
        line(command);
      }
    }
    socket.on('data', read);
  }
  const server = tls?.mode === 'implicit_tls'
    ? createTlsServer({ key: tls.key, cert: tls.cert }, receive)
    : createServer(receive);
  server.on('connection', (socket: Socket) => {
    observed.connections++;
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected an isolated SMTP listener.');
  function release() {
    if (!held || held.destroyed) throw new Error('No SMTP acknowledgement is waiting.');
    held.write('250 queued\r\n');
    held = undefined;
  }
  function takeText() {
    const message = captured;
    captured = undefined;
    control.captureAddress = '';
    if (!message) throw new Error('No delivery to the selected fixture address.');
    if (message.encoding === '7bit') return message.body;
    if (message.encoding !== 'quoted-printable') throw new Error('Unexpected fixture text encoding.');
    // The tested reset message contains ASCII text. Undo soft line breaks before byte escapes.
    return message.body.replace(/=\r\n/g, '').replace(/=([\da-f]{2})/gi, (_, octet: string) => String.fromCharCode(parseInt(octet, 16)));
  }
  async function close() {
    if (!server.listening) return;
    const stopped = new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    for (const socket of sockets) socket.destroy();
    await stopped;
  }
  return { control, observed, port: address.port, release, takeText, close };
}
