/** `tower start --print`: the commands to paste, for each shell somebody may paste them
 * into. They all read quotes, `$` and `%` differently, so one line can't do for all. */

/**
 * One argument, quoted for the shell that reads it. For cmd.exe the quotes stay paired
 * (`""` inside is one quote), so nothing in between is read as a command, and `%` is
 * split up so no variable is filled in. It holds through a .cmd file's `%*` too.
 */
export function quoteArg(arg: string, shell: "cmd" | "posix" | "powershell"): string {
  // Everything else means something to one of them, a backslash to a POSIX shell.
  const plain = shell === "posix" ? /^[\w./=+-][\w.:/=+-]*$/ : /^[\w./\\=+-][\w.:/\\=+-]*$/;
  if (plain.test(arg)) return arg;
  if (shell === "posix") return `'${arg.replace(/'/g, `'\\''`)}'`;
  if (shell === "powershell") return powershell(arg);
  if (/[\r\n]/.test(arg)) throw new Error("cmd.exe can't pass on an argument with a line break.");
  const inner = arg
    .replace(/(\\*)"/g, '$1$1""')
    .replace(/(\\+)$/, "$1$1")
    .replace(/%/g, "%%cd:~,%");
  return `"${inner}"`;
}

/** Text in PowerShell, which reads curly quotes as quotes too. */
const literal = (text: string): string => `'${text.replace(/['\u2018-\u201B]/g, "$&$&")}'`;

/** Windows PowerShell hands a program its arguments without escaping the quotes and
 * backslashes in them. */
function powershell(arg: string): string {
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"');
  const whole = /\s/.test(arg) ? escaped.replace(/(\\+)$/, "$1$1") : escaped;
  return literal(whole || '""');
}

interface Shell {
  name: string;
  quote: (arg: string) => string;
  enter: (folder: string) => string;
  set: (name: string, value: string) => string;
  /** It looks in the folder it is in before PATH, where the repository could have put a
   * claude of its own. */
  local?: true;
}

const posix = (arg: string): string => quoteArg(arg, "posix");
const cmd = (arg: string): string => quoteArg(arg, "cmd");

const POSIX: Shell = {
  name: "a terminal",
  quote: posix,
  enter: (folder) => `cd ${posix(folder)}`,
  set: (name, value) => `export ${name}=${posix(value)}`,
};

const WINDOWS: Shell[] = [
  {
    name: "PowerShell",
    quote: (arg) => quoteArg(arg, "powershell"),
    enter: (folder) => `Set-Location -LiteralPath ${literal(folder)}`,
    // Always quoted: a bare word here would be run as a command.
    set: (name, value) => `$env:${name} = ${literal(value)}`,
  },
  {
    name: "Command Prompt",
    local: true,
    quote: cmd,
    enter: (folder) => `cd /d ${cmd(folder)}`,
    set: (name, value) => `set ${cmd(`${name}=${value}`)}`,
  },
  { ...POSIX, name: "Git Bash" },
];

export function pasteable(
  platform: NodeJS.Platform,
  start: { folder: string; claude: string; env: Record<string, string>; args: string[] },
): string[] {
  const shells = platform === "win32" ? WINDOWS : [POSIX];
  return shells.flatMap((shell) => [
    `In ${shell.name}:`,
    `  ${shell.enter(start.folder)}`,
    ...Object.entries(start.env).map(([name, value]) => `  ${shell.set(name, value)}`),
    `  ${[shell.local ? start.claude : "claude", ...start.args].map(shell.quote).join(" ")}`,
  ]);
}
