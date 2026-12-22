// A small reader of shell command text (bash and zsh syntax alike): the simple commands it would run, as words.
// It is for guessing what a command is about to do, never for running it: quotes are removed, expansions stay as
// written, and text it cannot follow yields whatever was read up to there.

const OPERATOR = /[;&|()\n]/;
const BEFORE_COMMAND = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', '}', 'time', 'coproc', 'fi', 'done', 'esac', '-p']);

// text -> { commands: [{ words, stdin, out }], comments: [string] }. Command substitutions, process substitutions and
// subshells contribute their commands in place, since they run too. `stdin` is a heredoc's body and `out` the file its
// output goes to, when there is one.
export function parseShell(text) {
  const commands = [];
  const comments = [];
  let i = 0;

  function balanced(open, close) { // from just after an opener: the raw text up to its closer
    const start = i;
    for (let depth = 1; i < text.length; i++) {
      if (text[i] === '\\') i++;
      else if (text[i] === open) depth++;
      else if (text[i] === close && --depth === 0) return text.slice(start, i++);
    }
    return text.slice(start);
  }

  function dollar() { // at a `$` or a backtick: the raw text of the expansion, whose commands are collected
    const start = i;
    if (text[i] === '`') {
      const end = text.indexOf('`', i + 1);
      const inner = parseShell(text.slice(i + 1, end < 0 ? text.length : end));
      commands.push(...inner.commands);
      i = end < 0 ? text.length : end + 1;
    } else if (text.startsWith('$((', i)) {
      i += 2;
      balanced('(', ')');
    } else if (text.startsWith('$(', i)) {
      i += 2;
      list(')');
    } else if (text.startsWith('${', i)) {
      i += 2;
      balanced('{', '}');
    } else {
      i++;
    }
    return text.slice(start, i);
  }

  function word() { // at a word's first character
    let value = '';
    while (i < text.length) {
      const c = text[i];
      if (c === "'") {
        const end = text.indexOf("'", i + 1);
        value += text.slice(i + 1, end < 0 ? text.length : end);
        i = end < 0 ? text.length : end + 1;
      } else if (c === '"') {
        for (i++; i < text.length && text[i] !== '"';) {
          if (text[i] === '\\' && '"\\$`\n'.includes(text[i + 1])) {
            if (text[i + 1] !== '\n') value += text[i + 1];
            i += 2;
          } else if (text[i] === '`' || text[i] === '$') value += dollar();
          else value += text[i++];
        }
        i++;
      } else if (c === '\\') {
        if (text[i + 1] !== '\n') value += text[i + 1] ?? '';
        i += 2;
      } else if (c === '`' || c === '$') {
        value += dollar();
      } else if (c === ' ' || c === '\t' || c === '<' || c === '>' || OPERATOR.test(c)) {
        break;
      } else {
        value += c;
        i++;
      }
    }
    return value;
  }

  const blanks = () => { while (text[i] === ' ' || text[i] === '\t' || (text[i] === '\\' && text[i + 1] === '\n')) i += text[i] === '\\' ? 2 : 1; };

  function list(until) { // commands up to `until`, or the end
    let words = [];
    let stdin;
    let out;
    let heredocs = [];
    const flush = () => {
      while (BEFORE_COMMAND.has(words[0])) words.shift();
      if (words.length > 0) commands.push({ words, ...(stdin === undefined ? {} : { stdin }), ...(out === undefined ? {} : { out }) });
      words = [];
      stdin = undefined;
      out = undefined;
    };
    while (i < text.length) {
      blanks();
      const c = text[i];
      if (c === undefined) break;
      if (c === until) {
        i++;
        break;
      }
      if (c === '#') {
        const end = text.indexOf('\n', i);
        comments.push(text.slice(i + 1, end < 0 ? text.length : end).trim());
        i = end < 0 ? text.length : end;
      } else if (c === '\n' && heredocs.length > 0) {
        i++;
        const bodies = heredocs;
        heredocs = [];
        const last = commands.length;
        for (const { mark, strip } of bodies) {
          const body = [];
          while (i < text.length) {
            const end = text.indexOf('\n', i);
            const line = text.slice(i, end < 0 ? text.length : end);
            i = end < 0 ? text.length : end + 1;
            if ((strip ? line.replace(/^\t+/, '') : line) === mark) break;
            body.push(line);
          }
          stdin = body.join('\n');
        }
        if (words.length > 0) flush();
        else if (last > 0) commands[last - 1].stdin ??= stdin;
        stdin = undefined;
      } else if ((c === '<' || c === '>') && text[i + 1] === '(') {
        i += 2;
        list(')');
        words.push('/dev/fd/0');
      } else if (c === '<' || c === '>' || (c === '&' && text[i + 1] === '>')) {
        const redirect = /^(?:&>>?|<<<|<<-?|<>|[<>]&|>>|>\||[<>])/.exec(text.slice(i, i + 3))[0];
        i += redirect.length;
        blanks();
        const target = word();
        if (redirect === '<<' || redirect === '<<-') heredocs.push({ mark: target, strip: redirect === '<<-' });
        if (redirect === '<<<') stdin = target;
        if (redirect === '>') out = target;
      } else if (c === '(') {
        i++;
        if (words.length === 0) list(')');
        else balanced('(', ')'); // a function's (), an array's elements, a glob qualifier
        // `name()` starts a definition, whose body is read as commands
        if (words.length === 1 && /^[\w-]+$/.test(words[0]) && text[i - 1] === ')') words = [];
      } else if (OPERATOR.test(c)) {
        i++;
        flush();
      } else {
        const start = i;
        const value = word();
        // a file descriptor before a redirection is not an argument
        if (/^\d+$/.test(text.slice(start, i)) && (text[i] === '<' || text[i] === '>')) continue;
        words.push(value);
      }
    }
    flush();
  }

  while (i < text.length) list(undefined);
  return { commands, comments };
}
