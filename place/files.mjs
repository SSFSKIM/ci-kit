// Reading files a command names, and holding locks. A command's paths can be anything: a FIFO read to its end blocks for
// ever, with no timer able to end it, and takes the input the command itself was waiting for.
import { closeSync, constants, fstatSync, openSync, readSync, statSync, unlinkSync } from 'node:fs';

const { O_RDONLY, O_RDWR, O_CREAT, O_NONBLOCK, O_NOCTTY } = constants;

// The text of a regular file of at most `cap` bytes, or null. Anything else is not even opened: opening a FIFO lets a
// waiting writer through. The descriptor is asked again, since the path can change in between.
export function readRegular(path, cap = 256 * 1024) {
  let fd;
  try {
    if (!statSync(path).isFile()) return null;
    fd = openSync(path, O_RDONLY | O_NONBLOCK | O_NOCTTY);
    if (!fstatSync(fd).isFile()) return null;
    const buffer = Buffer.allocUnsafe(cap + 1); // counts what is read, since the size can change or say nothing
    let length = 0;
    for (let got; length <= cap && (got = readSync(fd, buffer, length, cap + 1 - length, null)) > 0;) length += got;
    return length > cap ? null : buffer.toString('utf8', 0, length);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// macOS's open(2) takes a flock with this flag; Node passes it on but gives it no name.
const O_EXLOCK = 0x20;

// -> release(), or null while another holds the lock. The kernel holds it for the open descriptor, so it ends with its
// owner however that dies, and nobody else can end it: there is no stale lock to judge, and the file itself means nothing.
// Elsewhere than macOS, where only the tests run, an exclusive file stands in for it.
export function tryLock(path) {
  const mac = process.platform === 'darwin';
  try {
    const fd = mac ? openSync(path, O_RDWR | O_CREAT | O_NONBLOCK | O_EXLOCK, 0o600) : openSync(`${path}.held`, 'wx', 0o600);
    return () => {
      closeSync(fd);
      if (!mac) unlinkSync(`${path}.held`);
    };
  } catch (e) {
    if (['EAGAIN', 'EWOULDBLOCK', 'EEXIST'].includes(e.code)) return null;
    throw e;
  }
}
