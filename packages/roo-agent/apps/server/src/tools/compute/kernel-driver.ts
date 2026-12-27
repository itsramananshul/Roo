/**
 * The Python program behind a `python` session (kernel.ts starts one per
 * conversation, confined by confine.ts).
 *
 * Protocol: one JSON request per line on fd 0, one JSON reply per line on
 * fd 3. Replies never share a pipe with the user's output, so nothing the
 * code prints (or a C extension writes to fd 1) can corrupt the protocol.
 * Before running anything the driver moves the request pipe to a private
 * descriptor and points fd 0 at /dev/null, so input() and subprocesses
 * cannot read requests.
 *
 * Per request it runs the cell like a notebook: every statement executes,
 * and if the last one is an expression its repr is returned. Open matplotlib
 * figures are saved as PNG into the request's figure directory and closed.
 */

export const KERNEL_DRIVER = String.raw`
import ast, io, json, os, sys, traceback, contextlib, importlib

_req_fd = os.dup(0)
_devnull = os.open(os.devnull, os.O_RDONLY)
os.dup2(_devnull, 0)
_reply_fd = os.dup(3)
os.close(3)
os.set_inheritable(_req_fd, False)
os.set_inheritable(_reply_fd, False)
_requests = os.fdopen(_req_fd, 'r', encoding='utf-8')
_replies = os.fdopen(_reply_fd, 'w', encoding='utf-8')
sys.stdin = io.StringIO('')

_MAX_TEXT = 200_000
_MAX_REPR = 20_000
_MAX_FIGURES = 8

if os.getcwd() not in sys.path:
    sys.path.insert(0, os.getcwd())

_ns = {'__name__': '__main__', '__builtins__': __builtins__}
_figure_counter = [0]


class _Capture(io.TextIOBase):
    """A text stream that keeps the first and last part of long output."""

    def __init__(self):
        self.head = []
        self.size = 0
        self.tail = io.StringIO()
        self.dropped = 0

    def writable(self):
        return True

    def write(self, text):
        if not isinstance(text, str):
            text = str(text)
        written = len(text)
        if self.size < _MAX_TEXT:
            room = _MAX_TEXT - self.size
            self.head.append(text[:room])
            self.size += min(len(text), room)
            text = text[room:]
        if text:
            self.dropped += len(text)
            self.tail.write(text)
            if self.tail.tell() > 20_000:
                kept = self.tail.getvalue()[-10_000:]
                self.tail = io.StringIO()
                self.tail.write(kept)
        return written

    def value(self):
        head = ''.join(self.head)
        if not self.dropped:
            return head
        tail = self.tail.getvalue()[-10_000:]
        return head + '\n[... %d characters omitted ...]\n' % (self.dropped - len(tail)) + tail


def _short_repr(value):
    try:
        mod = type(value).__module__ or ''
        if mod.startswith('pandas'):
            import pandas
            with pandas.option_context('display.max_rows', 60, 'display.max_columns', 30, 'display.width', 160):
                text = repr(value)
        else:
            text = repr(value)
    except Exception as error:
        text = '<repr failed: %s>' % error
    if len(text) > _MAX_REPR:
        text = text[:_MAX_REPR] + '... [%d more characters]' % (len(text) - _MAX_REPR)
    return text


def _latex(value):
    mod = type(value).__module__ or ''
    if not mod.startswith('sympy'):
        return None
    try:
        import sympy
        return sympy.latex(value)
    except Exception:
        return None


def _save_figures(figdir):
    if 'matplotlib.pyplot' not in sys.modules:
        return [], 0
    plt = sys.modules['matplotlib.pyplot']
    saved = []
    numbers = plt.get_fignums()
    for num in numbers[:_MAX_FIGURES]:
        fig = plt.figure(num)
        os.makedirs(figdir, exist_ok=True)
        number = _figure_counter[0] + 1
        while os.path.exists(os.path.join(figdir, 'figure-%d.png' % number)):
            number += 1
        _figure_counter[0] = number
        path = os.path.join(figdir, 'figure-%d.png' % number)
        try:
            fig.savefig(path, dpi=100, bbox_inches='tight')
            saved.append(path)
        except Exception as error:
            sys.stderr.write('Could not save figure %s: %s\n' % (num, error))
    plt.close('all')
    return saved, max(0, len(numbers) - _MAX_FIGURES)


def _format_error(error):
    frames = traceback.extract_tb(error.__traceback__)
    # Drop the driver's own frames (it runs as -c, so '<string>'); keep the
    # user's cell and library frames.
    frames = [f for f in frames if f.filename != '<string>']
    lines = traceback.format_list(frames)
    lines += traceback.format_exception_only(type(error), error)
    return 'Traceback (most recent call last):\n' + ''.join(lines)


def _run(code, figdir):
    out, err = _Capture(), _Capture()
    result = None
    latex = None
    error = None
    importlib.invalidate_caches()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        try:
            tree = ast.parse(code, '<cell>', 'exec')
            last = None
            if tree.body and isinstance(tree.body[-1], ast.Expr):
                last = ast.Expression(tree.body.pop().value)
            exec(compile(tree, '<cell>', 'exec'), _ns)
            if last is not None:
                value = eval(compile(last, '<cell>', 'eval'), _ns)
                if value is not None:
                    _ns['_'] = value
                    result = _short_repr(value)
                    latex = _latex(value)
        except SystemExit as exit_error:
            error = 'SystemExit(%r): exit() ends the cell, not the session.' % (exit_error.code,)
        except BaseException as exc:
            error = _format_error(exc)
        try:
            figures, skipped = _save_figures(figdir)
        except BaseException as exc:
            figures, skipped = [], 0
            sys.stderr.write('Figure capture failed: %s\n' % exc)
    sys.stdout.flush()
    sys.stderr.flush()
    return {
        'stdout': out.value(),
        'stderr': err.value(),
        'result': result,
        'latex': latex,
        'error': error,
        'figures': figures,
        'skippedFigures': skipped,
    }


def _main():
    _replies.write(json.dumps({'ready': True, 'python': sys.version.split()[0]}) + '\n')
    _replies.flush()
    for line in _requests:
        line = line.strip()
        if not line:
            continue
        request = {}
        try:
            request = json.loads(line)
            reply = _run(request.get('code', ''), request.get('figdir', 'figures'))
        except BaseException as exc:
            reply = {'error': 'Kernel error: %s' % exc, 'figures': []}
        reply['id'] = request.get('id') if isinstance(request, dict) else None
        _replies.write(json.dumps(reply) + '\n')
        _replies.flush()


_main()
`
