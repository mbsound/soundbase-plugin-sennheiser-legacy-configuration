// Which receivers this plugin has asked for remote access. The note is made
// before asking, so access granted late, or during a close, is still given
// back; and it outlives a session, so access left behind by a dropout is too.
// Access this computer holds without such a note belongs to another program
// here: it is used, never given up.
//
// A receiver is its address and port: simulators share one address.

const asked = new Set();

export const access = {
  asked: (family, host, port) => asked.has(`${family}:${host}:${port}`),
  note: (family, host, port, on) => (on ? asked.add(`${family}:${host}:${port}`) : asked.delete(`${family}:${host}:${port}`)),
};
