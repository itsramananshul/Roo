/**
 * The Python half of the `math` and `plot` tools (science.ts, plot-tool.ts).
 *
 * Each call runs this program once in the managed environment, confined like
 * a kernel (no network, writes only to the workspace). helper.ts sends this
 * program and then the request, one JSON object, over stdin; the reply is one
 * JSON object printed after REPLY_MARKER on stdout. Anything else the
 * libraries print goes to stderr, so it cannot be mistaken for the reply.
 *
 * Expressions never run as Python: sympy only turns the text into Python
 * notation, and _value works that out itself from a fixed list of maths. The
 * confinement exists on macOS only and `math` never asks the user first
 * (code-approval.ts), so this is what keeps an expression from reaching their
 * files.
 */

export const REPLY_MARKER = '@@ROO-COMPUTE-REPLY@@'

export const COMPUTE_HELPER = String.raw`
import ast, builtins, contextlib, io, json, math, operator, os, re, sys, threading, time, tokenize, unicodedata

MARKER = '@@ROO-COMPUTE-REPLY@@'


class UserError(Exception):
    pass


class NotMaths(Exception):
    """Part of an expression that is not maths; _parse names the expression."""


# ---------------------------------------------------------------- sympy ----

# What an expression may use, besides sympy's mathematical functions (sin, gamma,
# Max, Piecewise ...). Nothing here reads, writes, shows or runs anything.
_ALLOWED = """
pi E I oo zoo nan true false EulerGamma GoldenRatio TribonacciConstant Catalan
EmptySet Reals Integers Naturals Naturals0 Rationals Complexes
Symbol Function Integer Float Rational Dummy Tuple Lambda Add Mul Pow
Eq Ne Lt Le Gt Ge Equality Unequality LessThan GreaterThan StrictLessThan StrictGreaterThan
Matrix ImmutableMatrix eye zeros ones diag wronskian hessian casoratian GramSchmidt
hadamard_product kronecker_product det trace rot_axis1 rot_axis2 rot_axis3
Sum Product Integral Derivative Limit Order O Subs
Interval FiniteSet Union Intersection Complement Range
sqrt cbrt root real_root E1 exquo quo rem div degree LC LM LT Poly CRootOf RootOf rootof
diff integrate limit series summation product residue differentiate_finite
simplify expand factor apart together cancel collect rcollect ratsimp radsimp rad deg
trigsimp powsimp powdenest combsimp gammasimp hyperexpand logcombine besselsimp
expand_trig expand_log expand_mul expand_func expand_complex expand_power_base
expand_power_exp expand_multinomial separatevars fraction numer denom nsimplify N
piecewise_fold signsimp factor_terms factor_list horner cse posify
gcd lcm gcdex resultant discriminant roots real_roots nroots all_roots ground_roots
groebner sqf sqf_list content primitive monic minimal_polynomial minpoly decompose
solve solveset linsolve nonlinsolve reduce_inequalities rsolve dsolve
isprime prime primerange nextprime prevprime randprime primorial factorint primefactors
divisors divisor_count proper_divisors perfect_power multiplicity integer_nthroot
integer_log mod_inverse primitive_root n_order discrete_log is_perfect npartitions
sqrt_mod is_quad_residue continued_fraction egyptian_fraction
laplace_transform inverse_laplace_transform fourier_transform inverse_fourier_transform
mellin_transform fourier_series interpolate interpolating_poly
legendre_poly chebyshevt_poly chebyshevu_poly hermite_poly laguerre_poly cyclotomic_poly
stationary_points singularities maximum minimum periodicity is_increasing is_decreasing
idiff euler_equations linear_eq_to_matrix convolution
""".split()

# Methods and properties an expression may use on a value: (x**2).subs(x, 3), M.T
_METHODS = frozenset("""
subs evalf n doit diff integrate limit series simplify expand factor apart together cancel
collect coeff as_real_imag as_numer_denom conjugate transpose adjoint T H C inv det trace
rank rref nullspace columnspace rowspace eigenvals eigenvects charpoly adjugate
cofactor_matrix cofactor minor norm dot cross diagonalize jordan_form exp LUsolve solve
row col shape rows cols reshape row_join col_join lhs rhs args removeO rewrite
trigsimp nsimplify all_coeffs coeffs degree as_expr is_diagonalizable
""".split())

# Text that only picks an option: limit(1/x, x, 0, '+'), Poly(x, domain='QQ')
_CHOICES = frozenset(['+', '-', '+-', 'ZZ', 'QQ', 'RR', 'CC', 'EX', 'LU', 'GE', 'ADJ'])
_NAME = re.compile(r'[^\W\d]\w*')
_NUMBER = re.compile(r'[\d.eE+/ _-]+')
_KNOWN = None


def _sympy():
    import sympy
    return sympy


def _known():
    """The names an expression may use, by name."""
    global _KNOWN
    if _KNOWN is None:
        sympy = _sympy()
        from sympy.core.function import FunctionClass
        _KNOWN = {n: o for n, o in vars(sympy).items() if isinstance(o, FunctionClass)}
        _KNOWN.update({n: getattr(sympy, n) for n in _ALLOWED})
        _KNOWN.update(S=sympy.S, max=sympy.Max, min=sympy.Min, abs=abs, pow=pow,
                      round=round, sum=sum, divmod=divmod, len=len, nsolve=_nsolve)
    return _KNOWN


def _no_unknown_functions(*exprs):
    """For what sympy computes by writing a Python function: known maths only."""
    sympy = _sympy()
    from sympy.core.function import AppliedUndef
    for expr in exprs:
        if isinstance(expr, (list, tuple)):
            _no_unknown_functions(*expr)
            continue
        for unknown in sympy.sympify(expr).atoms(AppliedUndef):
            raise UserError('unknown function %s' % unknown.func)


def _nsolve(*args, **options):
    _no_unknown_functions(*args)
    return _sympy().nsolve(*args, **options)


def _locals(sympy, names=()):
    local = {'e': sympy.E, 'E': sympy.E, 'pi': sympy.pi, 'oo': sympy.oo, 'inf': sympy.oo,
             'i': sympy.I, 'I': sympy.I, 'ln': sympy.log, 'Matrix': sympy.Matrix}
    # Names sympy lacks; without them log10(100) is read as l*o*g*10*100.
    local.update({'log10': lambda x: sympy.log(x, 10), 'log2': lambda x: sympy.log(x, 2)})
    for name in ('sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'sinh', 'cosh', 'tanh', 'coth', 'sech', 'csch'):
        local['arc' + name] = getattr(sympy, 'a' + name)
    for name in names:
        local[name] = sympy.Symbol(name)
    return local


# How the words of this request were read, for the note under the answer.
_readings = {'name': [], 'product': [], 'constant': []}


def _note_reading(kind, word):
    if word not in _readings[kind]:
        _readings[kind].append(word)


def _reading_notes(action):
    notes = []
    if _readings['name']:
        notes.append('read as one variable each: %s (write * between letters for a product)' % ', '.join(_readings['name']))
    if _readings['product']:
        notes.append('read as a product of single letters: %s' % ', '.join(_readings['product']))
    if action == 'solve' and _readings['constant']:
        meaning = {'E': 'E was read as the number 2.718...', 'I': 'I was read as the imaginary unit'}
        notes.append('%s; if it is a variable, give it another name, such as %s_0' % (
            ' and '.join(meaning[c] for c in _readings['constant']), _readings['constant'][0]))
    return notes


# "time", "Vin" and "area" look like words; "mgh", "ikx" and "kxe" do not.
# Letters that also make sense as a product ("mad", "kit", "kaxy") stay one.
def _looks_like_word(word):
    if not (word.isupper() or word[1:].islower()):
        return any(len(run) > 2 and _looks_like_word(run) for run in re.findall('[A-Z]?[a-z]+', word))
    lower = word.lower()
    if len(word) < 3 or (word.isupper() and len(word) == 3):
        return False
    algebra = any(c in 'xyz' for c in lower)
    if not re.search('[^aeiou][aeiou]+[^aeiou]', lower):
        vowels = sum(c in 'aeiou' for c in lower)
        return (len(word) > 3 and vowels > 1 and not algebra and lower[0] != 'i'
                and any(c in 'eo' for c in lower) and ''.join(sorted(lower)) != lower)
    if any(c in 'eo' for c in lower):
        return True
    if 'i' in lower:
        return not word.isupper() and not algebra and (len(word) > 3 or word[0].isupper())
    if word[0].isupper() and re.search('[^aeiou][aeiou]+[^aeiou]', word[1:]):
        return True
    return not algebra and (len(word) > 4 or len(set(lower)) < len(word))


def _is_letter_name(word):
    if len(word) == 1 or word in ('hbar', 'ell'):
        return True
    try:
        return bool(unicodedata.lookup('GREEK SMALL LETTER ' + word))
    except KeyError:
        return False


# The variables an unknown word stands for. exponent has the letters of the
# power that follows it, if any: "kxe^x" is k*x*e^x, "time^2" is a square.
def _split_word(word, local, names, exponent=()):
    if word in local or '_' in word or _is_letter_name(word):
        return [word]
    parts = re.findall(r'[^\W\d]+\d*', word)
    if len(parts) > 1:
        return [name for part in parts[:-1] for name in _split_word(part, local, names)] + _split_word(parts[-1], local, names, exponent)
    letters = word.rstrip('0123456789')
    digits = word[len(letters):]
    if digits:
        # A number belongs to the letter in front of it: Gm1 is G*m1.
        if _is_letter_name(letters) or re.search('[^aeiou][aeiou]+[^aeiou]', letters.lower()):
            return [word]
        return _split_word(letters[:-1], local, names) + [letters[-1] + digits]
    if all(c in names for c in word):
        return list(word)
    if re.fullmatch('pi[^aeiou]{1,2}', word):
        return ['pi'] + list(word[2:])
    if word[-1] == 'e' and exponent and any(c in exponent or c in 'xyz' for c in word[:-1]):
        return _split_word(word[:-1], local, names) + ['e']
    if _looks_like_word(word):
        _note_reading('name', word)
        return [word]
    if re.search('[^aeiou][aeiou]+[^aeiou]', word.lower()):
        _note_reading('product', word)
    return list(word)


_FUNCTIONS = '(?:arc|a)?(?:sin|cos|tan)h?|sqrt|exp|ln|log10|log2|log'


# Replaces sympy's own splitting, which turns every name it does not know into
# single letters: x1 + x2 became 3*x and time became t*I*m*e.
def _split_names(names):
    def split(tokens, local, known):
        sympy = _sympy()
        result, at = [], 0
        while at < len(tokens):
            token = tokens[at]
            # sympy has marked every unknown name as Symbol('name') by now, or as
            # Function('name') before a parenthesis; one written out has a STRING.
            quoted = tokens[at + 2] if at + 2 < len(tokens) else (None, '')
            if token[1] not in ('Symbol', 'Function') or quoted[0] != tokenize.NAME or quoted[1][:1] not in ('"', "'"):
                if token[1] in ('E', 'I') and local.get(token[1]) in (sympy.E, sympy.I) and tokens[at - 1][1] != '.':
                    _note_reading('constant', token[1])
                result.append(token)
                at += 1
                continue
            word = quoted[1][1:-1]
            if not re.sub('[0-9]', '', word).isalpha() and '_' not in word:
                raise UserError('could not read %s; write powers with ^, such as x^2' % word)
            called = token[1] == 'Function'
            after = tokens[at + 4:]
            at += 4
            glued = re.fullmatch('(?:[a-z]?(%s)([0-9]+[a-z]*|[xyz]))+' % _FUNCTIONS, word)
            if glued and not called:
                raise UserError('unclear name %s: write %s(%s) for the function, or use another name for a variable' % (word, glued[1], glued[2]))
            before = re.fullmatch('([^_]+?)(%s)' % _FUNCTIONS, word) if called else None
            if before and re.match('a(?!rc)', before[2]):
                raise UserError('unclear name %s: write * or a space before the function' % word)
            if before:
                pieces = _split_word(before[1], local, names) + [before[2]]
            else:
                pieces = _split_word(word, local, names, _power_letters(after))
            if pieces == [word]:
                if called and word.isalpha() and _looks_like_word(word) and not _is_letter_name(word):
                    raise UserError('unknown function %s' % word)
                result.extend([(tokenize.NAME, 'Symbol' if any(c.isdigit() for c in word) else token[1]),
                               (tokenize.OP, '('), (tokenize.NAME, repr(word)), (tokenize.OP, ')')])
                continue
            for piece in pieces:
                if piece in local or (before and piece == before[2]):
                    if piece in ('E', 'I') and piece not in names:
                        _note_reading('constant', piece)
                    result.append((tokenize.NAME, piece))
                else:
                    result.extend([(tokenize.NAME, 'Symbol'), (tokenize.OP, '('), (tokenize.NAME, repr(piece)), (tokenize.OP, ')')])
        return result
    return split


def _power_letters(tokens):
    if not tokens or tokens[0][1] not in ('^', '**'):
        return set()
    letters, depth = set(), 0
    for kind, text in tokens[1:]:
        if text == '(':
            depth += 1
        elif text == ')':
            depth -= 1
            if depth <= 0:
                break
        elif kind == tokenize.NAME and text not in ('Symbol', 'Function', 'Integer', 'Float'):
            letters.update(c for c in text if c.isalpha())
            if depth == 0:
                break
    return letters


def _is_value(value):
    sympy = _sympy()
    if isinstance(value, (list, tuple, set)):
        return all(_is_value(item) for item in value)
    return isinstance(value, (sympy.Basic, sympy.MatrixBase, bool, int, float, complex))


# Functions that are used as variables: N*k, gamma*2, S = 2*pi*r*h.
def _functions_as_variables(text):
    sympy = _sympy()
    try:
        tokens = list(tokenize.generate_tokens(io.StringIO(text).readline))
    except Exception:
        return set()
    bare, applied = set(), set()
    for token, following in zip(tokens, tokens[1:]):
        word = token.string
        if token.type != tokenize.NAME:
            continue
        known = getattr(sympy, word) if word in sympy.__all__ else getattr(builtins, word, None)
        elementary = isinstance(known, type) and issubclass(known, sympy.Function) and word not in ('beta', 'gamma', 'zeta')
        if known is None or isinstance(known, sympy.Basic) or elementary:
            continue
        used = following.string in ('(', '.') or following.type in (tokenize.NAME, tokenize.NUMBER)
        (applied if used else bare).add(word)
    return bare - applied


_SIGNS = {'−': '-', '–': '-', '×': '*', '·': '*', '⋅': '*', '∙': '*', '÷': '/', '∕': '/', '⁄': '/',
          '≤': '<=', '≥': '>=', '≠': '!=', 'π': ' pi '}


# The signs of printed math, as in text copied from a web page or a PDF. Python
# allows most of them in names, so sympy read 2x − 4 as a product of variables.
def _plain_signs(text):
    text = re.sub(r'√\s*(?=\()', ' sqrt', text)
    text = re.sub(r'√\s*(\d+(?:\.\d+)?(?![\d.])|[^\W\d])(?![\w^⁰-⁹]|\s*\*\*)', r' sqrt(\1)', text)
    if '√' in text:
        raise UserError('unclear root in %s; write it with parentheses, such as √(2x)' % text.strip())
    if re.search('[ʰ-ˣⁱ⁺-ⁿ]', text):
        raise UserError('could not read the raised characters in %s; write powers with ^, such as x^2' % text.strip())
    text = re.sub('[⁰¹²³⁴-⁹]+', lambda power: '**' + unicodedata.normalize('NFKC', power[0]), text)
    return ''.join(_SIGNS.get(c, c) for c in text)


_MIXED_NUMBER = re.compile(r'(?<![\w./])(\d+)\s+(\d+)\s*/\s*(\d+)(?![\d.])')


# "3 1/2" is 3 + 1/2, not 3 * 1/2: a whole number and a fraction.
def _mixed_numbers(text):
    return _MIXED_NUMBER.sub(r'(\1 + \2/\3)', text)


_BINARY = {
    ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul,
    ast.Div: operator.truediv, ast.FloorDiv: operator.floordiv, ast.Mod: operator.mod,
    ast.Pow: operator.pow, ast.MatMult: operator.matmul, ast.BitAnd: operator.and_,
    ast.BitOr: operator.or_, ast.BitXor: operator.xor,
}
_UNARY = {ast.UAdd: operator.pos, ast.USub: operator.neg, ast.Invert: operator.invert}
_COMPARE = {ast.Eq: operator.eq, ast.NotEq: operator.ne, ast.Lt: operator.lt,
            ast.LtE: operator.le, ast.Gt: operator.gt, ast.GtE: operator.ge}


def _text(text, func=None):
    """The text in Symbol('x') or Float('1.5'), or an option. No other text is
    let through: sympy reads what it is given as an expression, by running it."""
    sympy = _sympy()
    named = func in (sympy.Symbol, sympy.Function, sympy.Dummy)
    numeric = func in (sympy.Integer, sympy.Float, sympy.Rational)
    if text in _CHOICES or (named and _NAME.fullmatch(text)) or (numeric and _NUMBER.fullmatch(text)):
        return text
    raise NotMaths('text in quotes is not allowed here')


def _value(node, names):
    """Works out one node of an expression, from known maths only."""
    def value(child):
        return _value(child, names)
    kind = type(node)
    if kind is ast.Constant:
        if isinstance(node.value, str):
            return _text(node.value)
        if node.value is None or isinstance(node.value, (int, float)):
            return node.value
        raise NotMaths('%r is not part of an expression' % node.value)
    if kind is ast.Name:
        if node.id in names:
            return names[node.id]
        raise NotMaths('unknown name %s' % node.id)
    if kind is ast.BinOp and type(node.op) in _BINARY:
        return _BINARY[type(node.op)](value(node.left), value(node.right))
    if kind is ast.UnaryOp and type(node.op) in _UNARY:
        return _UNARY[type(node.op)](value(node.operand))
    if kind is ast.Compare and len(node.ops) == 1 and type(node.ops[0]) in _COMPARE:
        return _COMPARE[type(node.ops[0])](value(node.left), value(node.comparators[0]))
    if kind is ast.List:
        return [value(item) for item in node.elts]
    if kind is ast.Tuple:
        return tuple(value(item) for item in node.elts)
    if kind is ast.Set:
        return {value(item) for item in node.elts}
    if kind is ast.Dict and None not in node.keys:
        return {value(k): value(v) for k, v in zip(node.keys, node.values)}
    if kind is ast.Subscript:
        return value(node.value)[value(node.slice)]
    if kind is ast.Slice:
        return slice(*[part and value(part) for part in (node.lower, node.upper, node.step)])
    if kind is ast.Attribute:
        owner = value(node.value)
        sympy = _sympy()
        if node.attr in _METHODS and isinstance(owner, (sympy.Basic, sympy.MatrixBase, sympy.Poly)):
            return getattr(owner, node.attr)
        if owner is sympy.S and isinstance(getattr(owner, node.attr, None), sympy.Basic):
            return getattr(owner, node.attr)
        raise NotMaths('.%s is not available here' % node.attr)
    if kind is ast.Call:
        func = value(node.func)
        args = []
        for item in node.args:
            is_text = type(item) is ast.Constant and isinstance(item.value, str)
            args.append(_text(item.value, func) if is_text else value(item))
        options = {}
        for option in node.keywords:
            if option.arg is None or option.arg.startswith('_'):
                raise NotMaths('that option is not allowed here')
            options[option.arg] = value(option.value)
        return func(*args, **options)
    raise NotMaths('%s is not part of an expression' % kind.__name__)


def _refuse_other_functions(text, names):
    """Says so when a function is missing here: sympy would read its name as
    variables and give a wrong answer."""
    sympy = _sympy()
    for name in re.findall(r'(?<![\w.])([^\W\d]\w*)\s*\(', text):
        if name not in names and (callable(getattr(sympy, name, None)) or hasattr(builtins, name)):
            raise NotMaths('%s() is not available here' % name)


_ARGUMENT_ENDS = frozenset(['*', '/', '//', '%', '+', '-', '<', '>', '<=', '>=', '==', '!=', '=', '!',
                            ',', ';', ':', '@', '&', '|', '->'])

_SKIPPED_TOKENS = frozenset([tokenize.ENCODING, tokenize.NL, tokenize.NEWLINE, tokenize.INDENT,
                             tokenize.DEDENT, tokenize.ENDMARKER, tokenize.COMMENT])


# A function written without brackets takes only the factors up to an explicit
# * or /, a sign or the next function: "sin x cos x" is sin(x)*cos(x), not
# sin(x*cos(x)).
def _bracket_functions(text, local, known):
    sympy = _sympy()

    def callable_name(token):
        if token[0] != tokenize.NAME:
            return False
        func = local.get(token[1])
        if func is None:
            func = known.get(token[1])
        return callable(func) and not isinstance(func, sympy.Symbol)

    try:
        tokens = [(kind, string) for kind, string, _, _, _ in tokenize.generate_tokens(io.StringIO(text).readline)
                  if kind not in _SKIPPED_TOKENS]
    except Exception:
        return text
    if any(kind == tokenize.ERRORTOKEN for kind, _ in tokens):
        return text

    def wrap(pieces):
        result, at = [], 0
        while at < len(pieces):
            token = pieces[at]
            following = pieces[at + 1] if at + 1 < len(pieces) else None
            if (callable_name(token) and following and following[0] in (tokenize.NAME, tokenize.NUMBER)
                    and not (at and pieces[at - 1] == (tokenize.OP, '.'))):
                depth, seen, end = 0, False, at + 1
                while end < len(pieces):
                    kind, value = pieces[end]
                    if kind == tokenize.OP:
                        if value in ('(', '[', '{'):
                            depth += 1
                        elif value in (')', ']', '}'):
                            if depth == 0:
                                break
                            depth -= 1
                        elif depth == 0 and value in _ARGUMENT_ENDS:
                            break
                    if depth == 0 and seen and callable_name(pieces[end]):
                        previous_kind, previous = pieces[end - 1]
                        if (previous_kind == tokenize.OP and previous in (')', ']', '}')) or (
                                previous_kind in (tokenize.NAME, tokenize.NUMBER)
                                and previous not in ('and', 'or', 'not', 'in', 'is', 'if', 'else', 'lambda')):
                            break
                    if depth == 0 and kind in (tokenize.NAME, tokenize.NUMBER):
                        seen = True
                    end += 1
                result.append(token)
                result.append((tokenize.OP, '('))
                result.extend(wrap(pieces[at + 1:end]))
                result.append((tokenize.OP, ')'))
                at = end
                continue
            result.append(token)
            at += 1
        return result

    try:
        return tokenize.untokenize(wrap(tokens))
    except Exception:
        return text


def _read(text, local, known, names):
    """One expression's value. sympy writes the text as Python; _value works it out."""
    from sympy.parsing.sympy_parser import (
        stringify_expr, standard_transformations, implicit_multiplication,
        implicit_application, function_exponentiation, convert_xor)
    text = _bracket_functions(text, local, known)
    transformations = standard_transformations + (
        _split_names(names), implicit_multiplication, implicit_application, function_exponentiation, convert_xor)
    code = stringify_expr(text, dict(local), known, transformations)
    return _value(ast.parse(code.strip(), mode='eval').body, {**known, **local})


def _parse(text, names=()):
    sympy = _sympy()
    text = _mixed_numbers(_plain_signs(text)).strip()
    if not text:
        raise UserError('empty expression')
    local, known = _locals(sympy, names), _known()
    variables = _functions_as_variables(text)
    # A function's name that maths here does not have is a variable. Python's types
    # are left to _split_names, which says how it read them: list, range.
    local.update({name: sympy.Symbol(name) for name in variables if name not in known and name not in local
                  and (name in sympy.__all__ or not isinstance(getattr(builtins, name), type))})
    value = failure = None
    try:
        _refuse_other_functions(text, {**known, **local})
        value = _read(text, local, known, names)
        if _is_value(value):
            return value
    except UserError:
        raise
    except Exception as error:
        failure = error
    if variables:
        try:
            return _read(text, {**local, **{name: sympy.Symbol(name) for name in variables}}, known, names)
        except Exception as error:
            failure = failure or error
    if failure:
        raise UserError('could not parse %r: %s' % (text, failure))
    return value


def _split_equations(text):
    parts = []
    for chunk in text.replace('\n', ';').split(';'):
        if chunk.strip():
            parts.append(chunk.strip())
    return parts


def _parse_relation(text, names=()):
    sympy = _sympy()
    text = _plain_signs(text)
    for op in ('<=', '>=', '!=', '==', '<', '>'):
        if op in text:
            left, right = text.split(op, 1)
            lhs, rhs = _parse(left, names), _parse(right, names)
            return {'<=': sympy.Le, '>=': sympy.Ge, '!=': sympy.Ne, '==': sympy.Eq,
                    '<': sympy.Lt, '>': sympy.Gt}[op](lhs, rhs)
    if '=' in text:
        left, right = text.split('=', 1)
        return sympy.Eq(_parse(left, names), _parse(right, names))
    return _parse(text, names)


# What an equation says is zero. solve reads an expression without = as one
# that is set to 0.
def _difference(rel):
    sympy = _sympy()
    return rel.lhs - rel.rhs if isinstance(rel, sympy.Eq) else rel


# Whether the two sides of an equation differ at a sample point.
def _differs(rel):
    sympy = _sympy()
    difference = _difference(rel)
    letters = sorted(difference.free_symbols, key=str)
    # A negative one too: sqrt(x^2) = x holds for positive numbers only.
    for sign in (1, -1):
        point = {s: sign * sympy.Rational(1237 + 410 * n, 1009) for n, s in enumerate(letters)}
        try:
            if abs(sympy.N(difference.subs(point), 30)) > 1e-12:
                return True
        except (TypeError, ValueError):
            pass
    return False


# Whether an equation holds everywhere. The sample points come first because
# simplify can take minutes on a long equation.
def _always_true(rel):
    sympy = _sympy()
    if not isinstance(rel, (sympy.Eq, sympy.Expr)):
        return rel is sympy.true
    return not _differs(rel) and sympy.simplify(_difference(rel)) == 0


# Every number as the fraction it is written as. Next to t = 1, a step of 2e-15 is
# lost in rounding.
def _exact(expr):
    sympy = _sympy()
    return expr.xreplace({n: sympy.Rational(str(n)) for n in expr.atoms(sympy.Float)})


# How far the two sides of an equation come apart between two points, and how
# much the terms change on the way.
def _change(difference, before, after):
    sympy = _sympy()
    wave = sympy.functions.elementary.trigonometric.TrigonometricFunction
    moving = [s for s in after if after[s] != before[s]]
    total = size = 0
    for term in sympy.Add.make_args(difference):
        if not term.has(*moving):
            continue
        here = sympy.N(term.subs(before), 60)
        change = sympy.N(term.subs(after), 60) - here
        waves = [w for w in term.atoms(wave) if w.has(*moving)]
        if waves:
            # A sine that comes back to its value has not changed: the rest is
            # rounding. It counts as about 1, also where it is 0. Not exactly
            # 1, or 1 - sin(x) would count as nothing.
            about = sympy.N(term.xreplace({w: sympy.Rational(6, 5) for w in waves}).subs(before), 60)
            if abs(change) <= 1e-9 * (abs(here) + abs(about)):
                continue
        total += change
        size += abs(change)
    return total, size


# One solution of linear equations, each a row of factors and then the right
# side. None if one of the first firm rows contradicts the rows before it; a
# later one that does is left out. What is left when two numbers cancel is
# rounding.
def _solve_rows(rows, firm):
    pivots = []
    for at, row in enumerate(rows):
        for column, pivot in pivots:
            factor = row[column]
            if factor != 0:
                left = [(a, factor * b) for a, b in zip(row, pivot)]
                row = [0 if abs(a - b) <= 1e-9 * (abs(a) + abs(b)) else a - b for a, b in left]
        column = next((n for n, a in enumerate(row[:-1]) if a != 0), None)
        if column is not None:
            pivots.append((column, [a / row[column] for a in row]))
        elif row[-1] != 0 and at < firm:
            return None
    values = [0] * (len(rows[0]) - 1)
    for column, pivot in reversed(pivots):
        parts = [-a * v for n, (a, v) in enumerate(zip(pivot, values)) if n != column] + [pivot[-1]]
        if abs(sum(parts)) > 1e-40 * sum(abs(p) for p in parts):
            values[column] = sum(parts)
    return values


# Whether there is a solution with var moved on by one period. The other unknowns
# may have to follow: with b = pi/2 - a, b moves when a does. This is done in
# numbers and compares changes only. The given solution is rounded, so solving
# the equations exactly from there finds a contradiction, and in SI units
# everything can be tiny or huge.
def _solution_moves(differences, solution, var, moved):
    sympy = _sympy()
    # The equations without a sine come first and say how the others follow. One
    # with a sine is only checked: in sin(x + y) = 1/2; x = y, y has to move on by
    # a period as well, which its slope does not show.
    wave = sympy.functions.elementary.trigonometric.TrigonometricFunction
    waving = [any(w.has(*solution) for w in d.atoms(wave)) for d in differences]
    differences = [d for d, w in zip(differences, waving) if not w] + [d for d, w in zip(differences, waving) if w]
    letters = set().union(*(d.free_symbols for d in differences), *(v.free_symbols for v in solution.values())) - set(solution)
    # Letters without a value may be anything; a number each will do here.
    point = {s: sympy.Rational(613 + 97 * n, 1009) for n, s in enumerate(sorted(letters, key=str))}
    before = {**point, **{s: sympy.N(v.subs(point), 60) for s, v in solution.items()}}
    after = {**before, var: sympy.N(moved.subs(point), 60)}
    others = [s for s in solution if s != var]
    # Newton's method. One step is enough when the others follow in proportion.
    for _ in range(12):
        changes = [_change(d, before, after) for d in differences]
        apart = [0 if abs(total) <= 1e-9 * size else total for total, size in changes]
        if not any(apart):
            return True
        steps = _solve_rows([[sympy.N(d.diff(s).subs(after), 60) for s in others] + [-total] for d, total in zip(differences, apart)], waving.count(False))
        if steps is None or not any(steps):
            return False
        after.update({s: after[s] + step for s, step in zip(others, steps)})
    return False


# Whether a sine, cosine or tangent makes the equations hold again one period
# further on. sympy lists the solutions of one period only.
def _repeats(relations, solutions):
    sympy = _sympy()
    differences = [sympy.expand_mul(_exact(_difference(rel))) for rel in relations if rel is not sympy.true]
    solutions = [{s: _exact(v) for s, v in solution.items()} for solution in solutions]
    waves = set().union(*(d.atoms(sympy.functions.elementary.trigonometric.TrigonometricFunction) for d in differences))
    for solution in solutions:
        tried = set()
        for wave in sorted(waves, key=str):
            for var in sorted(wave.free_symbols & set(solution), key=str):
                try:
                    angle = wave.args[0].subs({s: v for s, v in solution.items() if s != var})
                    here = solution[var]
                    for moved in sympy.solve(angle - angle.subs(var, here) - 2 * sympy.pi, var):
                        if (var, moved) in tried or any(moved == other.get(var) for other in solutions):
                            continue
                        tried.add((var, moved))
                        if _solution_moves(differences, solution, var, moved):
                            return True
                except (TypeError, ValueError, NotImplementedError):
                    continue
    return False


# The same, given up after some seconds: a try can take far longer than the
# solving did, and the answer must not wait for a note. sympy cannot be
# interrupted, so the thread is left behind and ends with this program.
def _repeats_within(seconds, *args):
    found = []

    def look():
        try:
            found.append(_repeats(*args))
        except Exception:
            pass

    # sympy recurses deeply, and a thread's own stack is small on a Mac.
    threading.stack_size(64 * 1024 * 1024)
    thread = threading.Thread(target=look, daemon=True)
    thread.start()
    thread.join(seconds)
    return found == [True]


# The solutions of a single equation, and whether they are decimals because there
# is no formula for them.
def _solve_one(relation, syms, digits):
    sympy = _sympy()
    poly = sympy.numer(sympy.together(_difference(relation))).as_poly(*syms) if len(syms) == 1 else None
    if poly is not None and (poly.degree() < 1 or not all(c.is_number for c in poly.coeffs())):
        poly = None
    solutions = []
    # Naming the exact roots can take minutes for high powers.
    if poly is None or poly.degree() <= 12:
        try:
            solutions = sympy.solve(relation, *syms, dict=True)
        except NotImplementedError:
            pass
        if poly is None or (solutions and not any(v.has(sympy.CRootOf) for sol in solutions for v in sol.values())):
            return solutions, False
    try:
        roots = [root for root in poly.sqf_part().nroots(n=digits + 15, maxsteps=200)
                 if _fits([_difference(relation)], {syms[0]: root})]
    except Exception:
        return solutions, False
    return [{syms[0]: root} for root in sorted(roots, key=lambda r: not r.is_real)], True


# Decimals are worked out with more digits than are shown.
def _rounded(solutions, digits):
    sympy = _sympy()

    def shown(value):
        if not value.has(sympy.Float) or value.free_symbols:
            return value
        value = sympy.N(value, digits + 10)
        parts = value.as_real_imag()
        # A part that is nothing next to the other one is rounding.
        real, imaginary = (0 if abs(p) <= 1e-15 * abs(value) else sympy.N(p, digits) for p in parts)
        return real + imaginary * sympy.I

    return [{s: shown(v) for s, v in sol.items()} for sol in solutions]


_DECIMALS = 'no closed form; decimal values shown'


# Whether the numbers of a solution fit every equation. None of the equations may
# divide by zero there.
def _fits(exprs, solution):
    sympy = _sympy()
    point = {s: sympy.N(v, 40) for s, v in solution.items()}
    beside = {s: v * (1 + n * sympy.Rational(1, 10**6)) if v else sympy.Rational(n, 10**6) for n, (s, v) in enumerate(point.items(), 1)}
    for expr in exprs:
        terms = [sympy.N(term.subs(point), 30) for term in sympy.Add.make_args(expr)]
        if any(term.has(sympy.nan, sympy.zoo, sympy.oo) for term in terms):
            return False
        total = sum(terms)
        if not total.free_symbols and abs(total) > 1e-12 * sum(abs(term) for term in terms):
            # The terms say nothing about a product such as (x + 1)*(x^5 - x + 1):
            # there the value has to be far smaller than right beside the solution.
            near = sympy.N(expr.subs(beside), 30)
            if not near.is_finite or abs(total) > 1e-12 * abs(near):
                return False
    return True


# Real solutions, looked for from some starting points for a few seconds.
def _solve_numerically(exprs, syms, digits):
    sympy = _sympy()
    if len(exprs) != len(syms) or set().union(*(e.free_symbols for e in exprs)) != set(syms):
        return []
    found = []
    stop = time.monotonic() + 5
    for n in range(60):
        if time.monotonic() > stop:
            break
        # Spread over both signs and over sizes from 0.1 to 10.
        start = [(-1) ** (n >> k) * 10 ** ((n * (0.618 + 0.283 * k)) % 2 - 1) for k in range(len(syms))]
        try:
            point = _nsolve(exprs, syms, start, prec=digits + 15)
            # Where a function only comes near zero, such as exp(-x), further
            # steps keep moving.
            again = _nsolve(exprs, syms, list(point), prec=2 * digits + 30)
        except Exception:
            continue
        if any(not v.is_real or abs(v - w) > 1e-10 * max(1, abs(w)) for v, w in zip(point, again)):
            continue
        if any(all(abs(v - w) <= 1e-8 * max(1, abs(w)) for v, w in zip(again, other)) for other in found):
            continue
        if _fits(exprs, dict(zip(syms, again))):
            found.append(list(again))
    return [dict(zip(syms, values)) for values in sorted(found)]


# A second try for equations of which sympy.solve returned nothing. It does so
# too when there are solutions but no formula for them, as for x^5 - x + 1 = 0.
# Returns the solutions, or None if it is not known whether there are any, and a
# note about them.
def _solve_again(relations, syms, digits):
    sympy = _sympy()
    if any(not isinstance(rel, (sympy.Eq, sympy.Expr)) for rel in relations if rel is not sympy.true):
        return [], None
    every = exprs = [_difference(rel) for rel in relations if rel is not sympy.true]
    left, known = list(syms), []
    while True:
        exprs = [e for e in exprs if e != 0 and sympy.expand(e) != 0]
        if any(e.has(sympy.nan, sympy.zoo) or not e.free_symbols & set(left) for e in exprs):
            return [], None
        # An unknown that one equation gives in terms of the others goes into the
        # rest. The one with the lowest powers there comes first, so that the rest
        # stays short.
        polys = {(n, s): e.as_poly(s) for n, e in enumerate(exprs) for s in left}
        powers = {key: 99 if poly is None else poly.degree() for key, poly in polys.items()}
        given = [(max((powers[m, s] for m in range(len(exprs)) if m != n), default=0), n, s)
                 for (n, s), poly in polys.items() if powers[n, s] == 1 and poly.LC().is_number]
        if not given:
            break
        _, n, var = min(given, key=lambda g: g[:2])
        value = -polys[n, var].nth(0) / polys[n, var].LC()
        exprs = [e.subs(var, value) for m, e in enumerate(exprs) if m != n]
        left.remove(var)
        known.append((var, value))

    def complete(solutions):
        for solution in solutions:
            for var, value in reversed(known):
                solution[var] = value.subs(solution)
        fitting = [s for s in solutions if _fits(every, s)]
        return _rounded([{var: s[var] for var in syms if var in s} for s in fitting], digits)

    if not exprs:
        return complete([{}]), None
    if len(exprs) == 1:
        solutions, decimals = _solve_one(exprs[0], left, digits)
        if solutions:
            return complete(solutions), _DECIMALS if decimals else None
        if len(left) == 1 and sympy.solveset(exprs[0], left[0], domain=sympy.S.Complexes) is sympy.S.EmptySet:
            return [], None
    # High powers can take minutes here.
    elif all(power <= 12 for power in powers.values()):
        try:
            if not sympy.solve_poly_system(exprs, *left, strict=True):
                return [], None
        except Exception:
            pass
    return complete(_solve_numerically(exprs, left, digits)) or None, 'real solutions found numerically; there may be more'


def _symbols(names_text):
    sympy = _sympy()
    if not names_text:
        return []
    names = [n.strip() for n in names_text.replace(' ', ',').split(',') if n.strip()]
    for name in names:
        if not _NAME.fullmatch(name):
            raise UserError('var must be variable names, not %r' % name)
    return [sympy.Symbol(name) for name in names]


def _var_names(req):
    return [s.name for s in _symbols(req.get('var') or '')]


def _pick_var(expr, req):
    syms = _symbols(req.get('var') or '')
    if syms:
        return syms[0]
    free = sorted(getattr(expr, 'free_symbols', []), key=lambda s: s.name)
    if len(free) == 1:
        return free[0]
    if not free:
        return _sympy().Symbol('x')
    raise UserError('the expression has several variables (%s); say which one with var' % ', '.join(s.name for s in free))


def _out(value, numeric=None, extra=None):
    sympy = _sympy()
    reply = {'text': sympy.sstr(value), 'latex': sympy.latex(value)}
    if numeric is not None:
        reply['numeric'] = numeric
    if extra:
        reply.update(extra)
    return reply


def _numeric(value, digits=15):
    sympy = _sympy()
    try:
        if getattr(value, 'free_symbols', None) or getattr(value, 'is_Integer', False):
            return None
        approx = sympy.N(value, digits)
        if approx == value:
            return None
        return sympy.sstr(approx)
    except Exception:
        return None


def op_sympy(req):
    for words in _readings.values():
        words.clear()
    reply = _sympy_reply(req)
    notes = [reply['note']] if reply.get('note') else []
    notes += _reading_notes(req['action'])
    if notes:
        reply['note'] = '; '.join(notes)
    return reply


def _sympy_reply(req):
    sympy = _sympy()
    action = req['action']
    expr_text = req.get('expr') or ''
    names = _var_names(req)
    digits = int(req.get('digits') or 15)

    if action == 'simplify':
        expr = _parse_relation(expr_text, names)
        value = sympy.simplify(expr)
        return _out(value, _numeric(value, digits))
    if action == 'expand':
        value = sympy.expand(_parse(expr_text, names))
        return _out(value)
    if action == 'factor':
        value = sympy.factor(_parse(expr_text, names))
        return _out(value)
    if action == 'evaluate':
        # A name that is given a value is a variable, also e, i or N.
        value = _parse(expr_text, names + list(req.get('subs') or {}))
        if req.get('subs'):
            value = value.subs({sympy.Symbol(k): _parse(str(v)) for k, v in req['subs'].items()})
        exact = sympy.nsimplify(value) if value.is_Float else sympy.simplify(value)
        if value.is_Float and abs(exact - value) > abs(value) * 1e-14:
            # nsimplify turns very small numbers into 0.
            exact, digits = value, min(digits, 15)
        approx = sympy.N(exact, digits)
        return {'text': '%s = %s' % (sympy.sstr(exact), sympy.sstr(approx)) if approx != exact else sympy.sstr(exact),
                'latex': sympy.latex(exact) + (' \\approx ' + sympy.latex(approx) if approx != exact else ''),
                'numeric': sympy.sstr(approx)}
    if action == 'solve':
        relations = [_parse_relation(part, names) for part in _split_equations(expr_text)]
        if not relations:
            raise UserError('nothing to solve')
        syms = _symbols(req.get('var') or '')
        if not syms:
            free = set()
            for rel in relations:
                free |= rel.free_symbols
            syms = sorted(free, key=lambda s: s.name)
        if any(isinstance(rel, sympy.core.relational.Relational) and not isinstance(rel, (sympy.Eq, sympy.Ne)) for rel in relations):
            if len(syms) != 1:
                raise UserError('inequalities need exactly one variable')
            value = sympy.reduce_inequalities(relations, syms[0])
            return _out(value)
        started = time.monotonic()
        try:
            solutions = sympy.solve(relations, syms, dict=True)
        except NotImplementedError:
            if not any(rel.has(sympy.Abs) for rel in relations):
                raise
            # solve refuses Abs unless the variables are known to be real.
            real_syms = [sympy.Symbol(s.name, real=True) for s in syms]
            back = dict(zip(real_syms, syms))
            real_relations = [rel.subs(dict(zip(syms, real_syms))) for rel in relations]
            solutions = [{back.get(k, k): v.subs(back) for k, v in solution.items()}
                         for solution in sympy.solve(real_relations, real_syms, dict=True)]
        solved_note = None
        # An empty list does not mean that there is no solution.
        if not solutions and len(relations) == 1 and isinstance(relations[0], (sympy.Eq, sympy.Expr)):
            solutions, decimals = _solve_one(relations[0], syms, digits)
            if decimals:
                solutions, solved_note = _rounded(solutions, digits), _DECIMALS
        took = time.monotonic() - started
        if not solutions:
            always = {'text': 'True for every value of %s for which both sides are defined.' % (', '.join(s.name for s in syms) or 'the variables'),
                      'latex': '\\text{true for every value}'}
            if all(rel is sympy.true for rel in relations):
                return always
            if len(relations) == 1 and len(syms) == 1:
                value = sympy.solveset(relations[0], syms[0], domain=sympy.S.Complexes)
                if value == sympy.S.Complexes and not _differs(relations[0]):
                    return always
                approx = [_numeric(v, digits) for v in value] if isinstance(value, sympy.FiniteSet) else []
                return _out(value, ', '.join(n for n in approx if n) or None,
                            extra={'note': 'solve found no closed form; solveset result shown'})
            if all(_always_true(rel) for rel in relations):
                return always
            solutions, solved_note = _solve_again(relations, syms, digits)
            if solutions is None:
                raise UserError('could not solve this; that does not mean that there is no solution')
            if not solutions:
                return {'text': 'No solution found.', 'latex': '\\emptyset'}
        lines, latex, numeric = [], [], []
        for sol in solutions:
            lines.append(', '.join('%s = %s' % (k, sympy.sstr(v)) for k, v in sol.items()))
            latex.append(', '.join('%s = %s' % (sympy.latex(k), sympy.latex(v)) for k, v in sol.items()))
            approx = []
            for k, v in sol.items():
                n = _numeric(v, digits)
                if n is not None:
                    approx.append('%s ≈ %s' % (k, n))
            if approx:
                numeric.append(', '.join(approx))
        reply = {'text': '\n'.join(lines), 'latex': ' \\quad '.join(latex)}
        if numeric:
            reply['numeric'] = '\n'.join(numeric)
        if solved_note:
            reply['note'] = solved_note
        elif _repeats_within(max(2, took), relations, solutions):
            reply['note'] = 'solutions within one period; the equation is periodic, so there are more'
        return reply
    if action == 'diff':
        expr = _parse(expr_text, names)
        var = _pick_var(expr, req)
        value = sympy.diff(expr, var, int(req.get('order') or 1))
        return _out(sympy.simplify(value))
    if action == 'integrate':
        expr = _parse(expr_text, names)
        var = _pick_var(expr, req)
        lower, upper = req.get('lower'), req.get('upper')
        if (lower is None) != (upper is None):
            raise UserError('a definite integral needs both lower and upper')
        if lower is not None:
            value = sympy.integrate(expr, (var, _parse(str(lower)), _parse(str(upper))))
            approx = _numeric(value, digits)
            if value.has(sympy.Integral):
                approx = sympy.sstr(sympy.N(sympy.Integral(expr, (var, _parse(str(lower)), _parse(str(upper)))), digits))
            return _out(value, approx)
        value = sympy.integrate(expr, var)
        note = None if not value.has(sympy.Integral) else 'no closed form found'
        return _out(value, extra={'note': note} if note else {'note': 'plus an arbitrary constant C'})
    if action == 'limit':
        expr = _parse(expr_text, names)
        var = _pick_var(expr, req)
        to = _parse(str(req.get('to', '0')))
        value = sympy.limit(expr, var, to, req.get('direction') or '+-')
        return _out(value, _numeric(value, digits))
    if action == 'series':
        expr = _parse(expr_text, names)
        var = _pick_var(expr, req)
        at = _parse(str(req.get('at', '0')))
        value = sympy.series(expr, var, at, int(req.get('order') or 6))
        return _out(value)
    if action == 'matrix':
        value = _parse(expr_text, names)
        if isinstance(value, (list, tuple)):
            value = sympy.Matrix(value)
        if not isinstance(value, sympy.MatrixBase):
            raise UserError('matrix needs a matrix such as [[1, 2], [3, 4]] or an expression of Matrix(...)')
        approximate = any(entry.has(sympy.Float) for entry in value)
        shown = value
        if approximate:
            # Decimal entries are fractions: rounding noise must not look like a
            # non-zero determinant or a rank above the real one.
            value = value.applyfunc(_exact)

        def display(result):
            if not approximate:
                return result
            if isinstance(result, sympy.MatrixBase):
                return result.evalf(digits)
            if isinstance(result, (list, tuple)):
                return type(result)(display(item) for item in result)
            if isinstance(result, sympy.Basic) and not result.free_symbols:
                return sympy.N(result, digits)
            return result

        op = req.get('matrixOp') or 'summary'
        if op == 'det':
            return _out(display(sympy.simplify(value.det())))
        if op == 'inverse':
            if value.rows != value.cols or value.det() == 0:
                raise UserError('the matrix is not invertible')
            return _out(display(sympy.simplify(value.inv())))
        if op == 'rref':
            reduced, pivots = value.rref()
            return _out(display(reduced), extra={'pivots': list(pivots)})
        if op == 'rank':
            return _out(value.rank())
        if op == 'transpose':
            return _out(display(value.T))
        if op == 'nullspace':
            return _out(display(value.nullspace()))
        if op == 'eigen':
            vals = value.eigenvals()
            vects = value.eigenvects()
            lines = ['eigenvalue %s (multiplicity %d): %s' % (sympy.sstr(display(v)), m, sympy.sstr(display([list(vec) for vec in vs]))) for v, m, vs in vects]
            latex = ',\\ '.join('\\lambda = %s' % sympy.latex(display(v)) for v in vals)
            return {'text': '\n'.join(lines), 'latex': latex}
        if op == 'charpoly':
            lam = sympy.Symbol('lambda')
            poly = value.charpoly(lam).as_expr()
            return _out(sympy.N(poly, digits) if approximate else poly)
        lines = ['%d x %d matrix' % (value.rows, value.cols), 'rank: %d' % value.rank()]
        latex = [sympy.latex(shown)]
        if value.rows == value.cols:
            det = sympy.simplify(value.det())
            lines.append('determinant: %s' % sympy.sstr(display(det)))
            latex.append('\\det = %s' % sympy.latex(display(det)))
            if det != 0:
                inv = sympy.simplify(value.inv())
                lines.append('inverse: %s' % sympy.sstr(display(inv)))
                latex.append('A^{-1} = %s' % sympy.latex(display(inv)))
        return {'text': '\n'.join(lines), 'latex': ' \\quad '.join(latex)}
    raise UserError('unknown action %s' % action)


# ---------------------------------------------------------------- units ----

_ureg = None


def _registry():
    global _ureg
    if _ureg is None:
        import pint
        _ureg = pint.UnitRegistry(autoconvert_offset_to_baseunit=True)
    return _ureg


def _is_offset_unit(word):
    ureg = _registry()
    try:
        return not ureg._units[ureg.get_name(word)].is_multiplicative
    except Exception:
        return False


def _is_constant(word):
    try:
        name = _registry().get_name(word)
    except Exception:
        return False
    return name.endswith('_constant') or name == 'elementary_charge'


# "25 degC" is a temperature, but in J/(g*degC) or degC/W the degree is a
# temperature difference. pint would read both as a temperature (274.15 K).
def _temperature_differences(text, per_degree):
    tokens = re.findall(r'\s+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|°?[^\W\d]\w*|\*\*|.', text, re.S)
    at = [i for i, token in enumerate(tokens) if not token.isspace()]
    words = ['/' if tokens[i] == 'per' else tokens[i] for i in at]

    def word(k):
        return words[k] if 0 <= k < len(words) else ''

    def is_number(k):
        return word(k)[:1].isdigit() or (word(k)[:1] == '.' and len(word(k)) > 1)

    def is_name(k):
        return word(k)[:1] == '°' or word(k)[:1].isalpha() or word(k)[:1] == '_'

    # Where the number in front of the unit starts: 25, or (80 - 20).
    def number_start(k):
        if word(k) == '*':
            k -= 1
        start = k
        if word(k) == ')':
            depth = 1
            while depth and start > 0:
                start -= 1
                depth += {')': 1, '(': -1}.get(word(start), 0)
                if is_name(start):
                    return None
        elif not is_number(k):
            return None
        before = start - 1
        if word(before) in ('+', '-') and word(before - 1) in ('', '(', '*', '/', '**'):
            start, before = before, before - 1
        return None if word(before) == '**' else start

    factors = []
    for k in range(len(words)):
        if not is_name(k) or not _is_offset_unit(words[k]):
            continue
        after = k + 1
        if word(after) in ('*', '/'):
            after += 1
            while word(after) == '(':
                after += 1
        start = number_start(k - 1)
        inside = word(k + 1) == '**' or (is_name(after) and not _is_constant(word(after)))
        if not inside and start is None:
            inside = word(k - 1) not in ('', '(', '+', '-')
        if inside:
            per_degree = True
            tokens[at[k]] = 'delta_' + _registry().get_name(words[k])
        elif start is not None:
            left, right = start - 1, k + 1
            while word(left) == '(' and word(right) == ')':
                left, right = left - 1, right + 1
            if word(left) in ('*', '/') or word(right) in ('*', '/'):
                factors.append((start, k))
    # c * m * 60 degC: with c per degree, 60 degC is a difference as well.
    # Otherwise (R * 25 degC) it is a temperature, kept together with its number.
    for start, k in factors:
        if per_degree:
            tokens[at[k]] = 'delta_' + _registry().get_name(words[k])
        else:
            tokens[at[start]] = '(' + tokens[at[start]]
            tokens[at[k]] += ')'
    return ''.join(tokens)


def _quantity(text, per_degree=False):
    ureg = _registry()
    text = _temperature_differences(_mixed_numbers(text.strip()).replace('^', '**'), per_degree)
    try:
        return ureg.Quantity(text)
    except Exception:
        try:
            return ureg.parse_expression(text)
        except Exception as error:
            raise UserError('could not read %r as a quantity: %s' % (text, error))


def _fmt_q(q, spec):
    # 12 significant digits hides float noise (211.99999999999991 -> 212).
    try:
        return format(q, '.12g' + spec)
    except Exception:
        try:
            return format(q, spec)
        except Exception:
            return str(q)


def op_units(req):
    import pint
    target = (req.get('to') or '').strip()
    unit = None
    if target:
        try:
            unit = _registry().parse_units(target.replace('^', '**'))
        except Exception as error:
            raise UserError('unknown unit %r: %s' % (target, error))
    q = _quantity(req['expr'], 'delta_' in str(unit))
    if not isinstance(q, pint.Quantity):
        q = _registry().Quantity(q)
    dims = str(q.dimensionality) or 'dimensionless'
    if target:
        if dims == '[temperature]' and 'delta_' in str(q.units) and _is_offset_unit(str(unit)):
            unit = _registry().parse_units('delta_' + str(unit))
        try:
            converted = q.to(unit)
        except pint.DimensionalityError:
            target_dims = str(_registry().Quantity(1, unit).dimensionality) or 'dimensionless'
            raise UserError('cannot convert %s (dimension %s) to %s (dimension %s): the dimensions differ' % (
                _fmt_q(q, '~P'), dims, target, target_dims))
        return {'text': '%s = %s' % (_fmt_q(q, '~P'), _fmt_q(converted, '~P')),
                'latex': '%s = %s' % (_fmt_q(q, '~L'), _fmt_q(converted, '~L')),
                'value': float(converted.magnitude) if hasattr(converted.magnitude, '__float__') else None,
                'unit': str(converted.units), 'dimension': dims}
    base = q.to_base_units()
    return {'text': '%s = %s (SI base units)\ndimension: %s' % (_fmt_q(q, '~P'), _fmt_q(base, '~P'), dims),
            'latex': '%s = %s' % (_fmt_q(q, '~L'), _fmt_q(base, '~L')),
            'dimension': dims}


# ------------------------------------------------------------ constants ----

_ALIASES = {
    'c': 'speed of light in vacuum', 'speed of light': 'speed of light in vacuum',
    'h': 'Planck constant', 'planck': 'Planck constant',
    'hbar': 'reduced Planck constant', 'k': 'Boltzmann constant', 'k_b': 'Boltzmann constant',
    'kb': 'Boltzmann constant', 'boltzmann': 'Boltzmann constant',
    'n_a': 'Avogadro constant', 'na': 'Avogadro constant', 'avogadro': 'Avogadro constant',
    'r': 'molar gas constant', 'gas constant': 'molar gas constant',
    'e': 'elementary charge', 'elementary charge': 'elementary charge',
    'g': 'standard acceleration of gravity', 'g_n': 'standard acceleration of gravity',
    'big_g': 'Newtonian constant of gravitation', 'gravitational constant': 'Newtonian constant of gravitation',
    'm_e': 'electron mass', 'm_p': 'proton mass', 'm_n': 'neutron mass',
    'epsilon_0': 'vacuum electric permittivity', 'eps0': 'vacuum electric permittivity',
    'mu_0': 'vacuum mag. permeability', 'mu0': 'vacuum mag. permeability',
    'f': 'Faraday constant', 'faraday': 'Faraday constant',
    'sigma': 'Stefan-Boltzmann constant', 'stefan-boltzmann': 'Stefan-Boltzmann constant',
    'a_0': 'Bohr radius', 'a0': 'Bohr radius', 'r_inf': 'Rydberg constant',
    'rydberg': 'Rydberg constant', 'u': 'atomic mass constant', 'amu': 'atomic mass constant',
    'atm': 'standard atmosphere', 'alpha': 'fine-structure constant',
    'wien': 'Wien wavelength displacement law constant', 'b': 'Wien wavelength displacement law constant',
    'mu_b': 'Bohr magneton',
}


def op_constant(req):
    from scipy import constants
    table = constants.physical_constants
    query = (req.get('name') or '').strip()
    if not query:
        raise UserError('constant needs a name, such as "Avogadro", "h" or "electron mass"')
    key = query.lower()
    names = []
    if query == 'G':
        names = [_ALIASES['big_g']]
    elif key in _ALIASES:
        names = [_ALIASES[key]]
    elif query in table:
        names = [query]
    else:
        names = constants.find(query)[:8]
        if not names:
            words = [w for w in key.replace('-', ' ').split() if w]
            names = [n for n in table if all(w in n.lower() for w in words)][:8]
    if not names:
        raise UserError('no CODATA constant matches %r' % query)
    lines, latex = [], []
    for name in names:
        value, unit, uncertainty = table[name]
        exact = uncertainty == 0
        lines.append('%s = %r %s%s' % (name, value, unit, ' (exact)' if exact else ' (standard uncertainty %r)' % uncertainty))
        mantissa, exponent = ('%.12e' % value).split('e')
        mantissa = mantissa.rstrip('0').rstrip('.')
        exponent = int(exponent)
        number = mantissa if exponent == 0 else '%s \\times 10^{%d}' % (mantissa, exponent)
        unit_tex = re.sub(r'\^(-?\d+)', r'^{\1}', unit).replace(' ', '\\,')
        latex.append('%s\\ \\mathrm{%s}' % (number, unit_tex) if unit else number)
    return {'text': '\n'.join(lines) + '\nSource: CODATA via scipy.constants.', 'latex': ' \\\\ '.join(latex)}


# ---------------------------------------------------------------- plots ----

PALETTE = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647']


def _pyplot():
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt
    from cycler import cycler
    plt.rcParams.update({
        'figure.figsize': (7, 4.5), 'figure.dpi': 100, 'savefig.dpi': 150,
        'axes.prop_cycle': cycler(color=PALETTE), 'axes.edgecolor': '#999999',
        'axes.labelcolor': '#191919', 'axes.titlesize': 13, 'axes.labelsize': 11,
        'axes.spines.top': False, 'axes.spines.right': False,
        'axes.grid': True, 'grid.color': '#dddddd', 'grid.linewidth': 0.6,
        'xtick.color': '#666666', 'ytick.color': '#666666',
        'lines.linewidth': 1.6, 'lines.markersize': 6, 'legend.frameon': False,
        'font.size': 10, 'text.color': '#191919',
        'font.family': 'sans-serif',
        # DejaVu Sans has no Chinese, Japanese or Korean glyphs; matplotlib
        # takes missing ones from the next installed font in this list.
        'font.sans-serif': [
            'DejaVu Sans', 'Hiragino Sans', 'Hiragino Kaku Gothic ProN',
            'Arial Unicode MS', 'Apple SD Gothic Neo', 'Yu Gothic', 'Meiryo',
            'Microsoft YaHei', 'SimHei', 'Malgun Gothic',
            'Noto Sans CJK JP', 'Noto Sans CJK SC', 'WenQuanYi Zen Hei',
        ],
    })
    return plt


def _save(plt, fig, req, stem):
    outdir = req['outdir']
    os.makedirs(outdir, exist_ok=True)
    base = os.path.join(outdir, stem)
    n = 1
    while os.path.exists('%s-%d.png' % (base, n)) or os.path.exists('%s-%d.svg' % (base, n)):
        n += 1
    base = '%s-%d' % (base, n)
    files = []
    png = base + '.png'
    fig.savefig(png, bbox_inches='tight')
    files.append(png)
    if req.get('format') == 'svg':
        fig.savefig(base + '.svg', bbox_inches='tight')
        files.append(base + '.svg')
    plt.close(fig)
    return files


_WORD = r'(?!(?:sin|cos|tan|cot|sec|csc|sinh|cosh|tanh|arcsin|arccos|arctan|log|ln|lg|exp|max|min|lim|mod|det|sgn)\b)\b[^\W\d_]{2,}\b'


# False for prices and prose that only happen to stand between two dollar signs:
# "$5 and $10", "US$/t or A$/t", "Price ($) and cost ($)". The neighbours are the
# characters outside the two signs.
def _looks_like_math(text, before='', after=''):
    s = text.strip()
    # matplotlib cannot draw these in maths.
    if not s or re.search(r'(?<!\\)[%#"]', s):
        return False
    # A bracket closes before one opens, or opens at the very end.
    if re.match(r'[^(\[\]{|\\]*\)', s) or s.endswith(('(', '/')):
        return False
    marked = re.search(r'\\[A-Za-z]|[_^]\S', s)
    plain = re.sub(r'\\[A-Za-z]+\s*\{[^{}]*\}|[_^](?:\{[^{}]*\}|\w+)|\\[A-Za-z]+', ' ', s)
    word = re.search(_WORD, plain)
    dangling = s[-1] in '+-*=<>,.;:&'
    if text != s and (word or dangling or after.isalnum()):
        return False
    if marked:
        return True
    if after.isdigit() or (after.isalpha() and dangling) or s[0] == '/':
        return False
    if before.isalnum() and not re.fullmatch(r'[A-Za-z][A-Za-z0-9.]*', text):
        return False
    if word and (s[0] == ']' or re.match(r'[\d.,]+[A-Za-z]?\s+' + _WORD, s)):
        return False
    return bool(re.search('[=<>]', s)) or not re.search(_WORD + r'\s+' + _WORD, s)


def _label(value):
    if not isinstance(value, str) or '$' not in value:
        return value
    parts = re.split(r'(?<!\\)\$', value)
    escape = lambda: re.sub(r'(?<!\\)\$', lambda m: '\\$', value)
    # An odd number of signs has no closing one; matplotlib would fail to draw.
    if len(parts) % 2 == 0:
        return escape()
    i = 1
    while i < len(parts):
        if parts[i] == '' and i + 2 < len(parts) and parts[i + 2] == '':
            # $$...$$ display maths.
            if not _looks_like_math(parts[i + 1], parts[i - 1][-1:], parts[i + 3][:1]):
                return escape()
            i += 4
            continue
        if not _looks_like_math(parts[i], parts[i - 1][-1:], parts[i + 1][:1]):
            return escape()
        i += 2
    return value


def _decorate(ax, req, legend):
    if req.get('title'):
        ax.set_title(_label(req['title']))
    if req.get('xlabel'):
        ax.set_xlabel(_label(req['xlabel']))
    if req.get('ylabel'):
        ax.set_ylabel(_label(req['ylabel']))
    if req.get('logx'):
        ax.set_xscale('log')
    if req.get('logy'):
        ax.set_yscale('log')
    if legend:
        ax.legend()


def _floats(values, name):
    try:
        return [float(v) for v in values]
    except Exception:
        raise UserError('%s must be a list of numbers' % name)


def _set_ylim(ax, req):
    if req.get('ylim'):
        ax.set_ylim(*[float(v) for v in req['ylim']])


# The places between two samples where a curve is torn, at a pole or a step, and
# whether it grows without end anywhere. Between two points of a connected curve
# the difference disappears as they come closer; at a tear it stays or grows.
def _find_tears(values, xs, ys):
    import numpy as np
    finite = ys[np.isfinite(ys)]
    if finite.size < 2:
        return np.array([], dtype=int), bool(np.isinf(ys).any())
    low, high = np.percentile(finite, [5, 95])
    jumps = np.abs(np.diff(ys))
    size = np.maximum(np.abs(ys[:-1]), np.abs(ys[1:]))
    # Smaller differences are rounding, or too small to see.
    at = np.flatnonzero(np.isfinite(jumps) & (jumps > 1e-6 * (high - low) + 1e-9 * size + 1e-12))
    a, b, fa, fb = xs[at], xs[at + 1], ys[at], ys[at + 1]
    for _ in range(40):
        # Not the exact middle, where 1/x and sin(x)/x have no value.
        middle = a + (b - a) * 0.4871
        fm = values(middle)
        left = np.abs(fm - fa) >= np.abs(fb - fm)
        a, fa = np.where(left, a, middle), np.where(left, fa, fm)
        b, fb = np.where(left, middle, b), np.where(left, fm, fb)
    after = np.nan_to_num(np.abs(fb - fa), nan=np.inf)
    # A pole with the same sign on both sides, such as 1/x^2, is not a tear.
    peak = int(np.nanargmax(np.where(np.isfinite(ys), np.abs(ys), np.nan)))
    lo, hi = xs[max(peak - 1, 0)], xs[min(peak + 1, len(xs) - 1)]
    top = abs(ys[peak])
    for _ in range(20):
        near = np.linspace(lo, hi, 9)
        heights = np.nan_to_num(np.abs(values(near)), nan=0)
        best = int(heights.argmax())
        lo, hi = near[max(best - 1, 0)], near[min(best + 1, 8)]
        top = max(top, heights[best])
    endless = np.isinf(ys).any() or (after > 10 * jumps[at]).any() or top > 10 * abs(ys[peak])
    return at[after > 0.2 * jumps[at]], bool(endless)


def op_plot_function(req):
    import numpy as np
    sympy = _sympy()
    plt = _pyplot()
    exprs = req.get('functions') or []
    if not exprs:
        raise UserError('function plots need functions, such as ["sin(x)", "x^2/4"]')
    var_name = req.get('var') or 'x'
    var = sympy.Symbol(var_name)
    lo, hi = req.get('range') or [-10, 10]
    lo, hi = float(_parse(str(lo))), float(_parse(str(hi)))
    if not lo < hi:
        raise UserError('range must be [low, high] with low < high')
    xs = np.linspace(lo, hi, int(req.get('samples') or 800))
    fig, ax = plt.subplots()
    labels = req.get('labels') or []
    poles = False
    for index, text in enumerate(exprs):
        expr = _parse(text, [var_name])
        extra = expr.free_symbols - {var}
        if extra:
            raise UserError('%s has other free symbols (%s); substitute numbers first' % (text, ', '.join(s.name for s in extra)))
        _no_unknown_functions(expr)
        f = sympy.lambdify(var, expr, modules=['scipy', 'numpy'])

        def values(at):
            with np.errstate(all='ignore'):
                found = np.asarray(f(at), dtype=complex) + np.zeros_like(at)
            return np.where(np.abs(found.imag) < 1e-12, found.real, np.nan)

        ys = values(xs)
        # Break the line at poles instead of drawing a vertical spike.
        with np.errstate(all='ignore'):
            tears, endless = _find_tears(values, xs, ys)
        poles = poles or endless
        label = _label(labels[index]) if index < len(labels) else '$%s$' % sympy.latex(expr)
        ax.plot(np.insert(xs, tears + 1, xs[tears]), np.insert(ys, tears + 1, np.nan), label=label)
    if req.get('ylim'):
        _set_ylim(ax, req)
    else:
        finite_vals = [line.get_ydata() for line in ax.get_lines()]
        allv = np.concatenate([np.asarray(v, dtype=float) for v in finite_vals])
        allv = allv[np.isfinite(allv)]
        if allv.size:
            # Near a pole the extremes dwarf everything else; then show the
            # central part of the values instead of the full range.
            lo_y, hi_y = np.percentile(allv, [5, 95])
            full_lo, full_hi = float(allv.min()), float(allv.max())
            if poles and hi_y > lo_y and full_hi - full_lo > 4 * (hi_y - lo_y):
                span = hi_y - lo_y
                ax.set_ylim(max(full_lo, lo_y - span / 2), min(full_hi, hi_y + span / 2))
    ax.axhline(0, color='#999999', linewidth=0.8)
    if lo < 0 < hi:
        ax.axvline(0, color='#999999', linewidth=0.8)
    req.setdefault('xlabel', var_name)
    _decorate(ax, req, legend=len(exprs) > 1 or bool(labels))
    files = _save(plt, fig, req, req.get('name') or 'function')
    return {'text': 'Plotted %s for %s in [%g, %g].' % (', '.join(exprs), var_name, lo, hi), 'files': files}


def op_plot_data(req):
    plt = _pyplot()
    kind = req.get('kind') or 'line'
    series = req.get('series') or []
    if not series and req.get('y') is not None:
        series = [{'x': req.get('x'), 'y': req['y'], 'label': req.get('label')}]
    if not series:
        raise UserError('data plots need y (and usually x) or series')
    if len(series) > 8:
        raise UserError('at most 8 series per chart; split the rest into another chart')
    fig, ax = plt.subplots()
    labelled = False
    if kind == 'bar':
        import numpy as np
        first = series[0]
        cats = first.get('x') or list(range(1, len(first['y']) + 1))
        keys = [json.dumps(category, sort_keys=True) for category in cats]
        if len(set(keys)) != len(keys):
            raise UserError('bar chart categories must be unique')
        n = len(series)
        width = 0.8 / n
        positions = np.arange(len(cats))
        for i, s in enumerate(series):
            ys = _floats(s['y'], 'y')
            xs = s.get('x')
            if xs is None:
                if len(ys) != len(cats):
                    raise UserError('every bar series needs one value per category')
            else:
                if len(xs) != len(ys):
                    raise UserError('x and y must have the same length')
                by_category = {}
                for category, value in zip(xs, ys):
                    key = json.dumps(category, sort_keys=True)
                    if key in by_category:
                        raise UserError('bar chart categories must be unique in each series')
                    by_category[key] = value
                if set(by_category) != set(keys):
                    raise UserError('every bar series must have the same categories as the first one')
                ys = [by_category[key] for key in keys]
            ax.bar(positions + (i - (n - 1) / 2) * width, ys, width * 0.92, label=_label(s.get('label')))
            labelled = labelled or bool(s.get('label'))
        ax.set_xticks(positions)
        ax.set_xticklabels([_label(str(c)) for c in cats])
        ax.grid(axis='x', visible=False)
    elif kind == 'histogram':
        for s in series:
            ax.hist(_floats(s['y'], 'y'), bins=req.get('bins') or 'auto', alpha=0.75 if len(series) > 1 else 1,
                    label=_label(s.get('label')), edgecolor='white', linewidth=0.8)
            labelled = labelled or bool(s.get('label'))
        req.setdefault('ylabel', 'count')
    else:
        for s in series:
            ys = _floats(s['y'], 'y')
            xs = _floats(s['x'], 'x') if s.get('x') is not None else list(range(len(ys)))
            if len(xs) != len(ys):
                raise UserError('x and y must have the same length')
            if kind == 'scatter':
                ax.scatter(xs, ys, s=36, label=_label(s.get('label')), edgecolors='white', linewidths=0.8, zorder=3)
            else:
                ax.plot(xs, ys, marker='o' if len(xs) <= 30 else None, label=_label(s.get('label')))
            labelled = labelled or bool(s.get('label'))
    _set_ylim(ax, req)
    _decorate(ax, req, legend=labelled and len(series) > 1)
    files = _save(plt, fig, req, req.get('name') or kind)
    return {'text': 'Plotted a %s chart with %d series.' % (kind, len(series)), 'files': files}


def _fit_model(model, degree):
    import numpy as np
    if model == 'linear':
        return (lambda x, a, b: a * x + b), ['slope', 'intercept'], 'y = slope*x + intercept'
    if model == 'proportional':
        return (lambda x, a: a * x), ['slope'], 'y = slope*x'
    if model == 'polynomial':
        names = ['a%d' % k for k in range(degree, -1, -1)]
        def f(x, *coeffs):
            return np.polyval(coeffs, x)
        terms = ' + '.join('a%d*x^%d' % (k, k) if k > 1 else ('a1*x' if k == 1 else 'a0') for k in range(degree, -1, -1))
        return f, names, 'y = ' + terms
    if model == 'exponential':
        return (lambda x, a, b: a * np.exp(b * x)), ['a', 'b'], 'y = a*exp(b*x)'
    if model == 'power':
        return (lambda x, a, b: a * np.power(x, b)), ['a', 'b'], 'y = a*x^b'
    if model == 'logarithmic':
        return (lambda x, a, b: a + b * np.log(x)), ['a', 'b'], 'y = a + b*ln(x)'
    raise UserError('unknown model %s' % model)


# Models that are sums of coefficient * known column have an exact solution.
# curve_fit estimates derivatives with steps in proportion to each coefficient,
# so a coefficient of about zero gave it no usable uncertainty.
def _least_squares(model, x, y, sigma, degree):
    import numpy as np
    if model == 'proportional':
        columns = x[:, None]
    elif model == 'logarithmic':
        columns = np.column_stack([np.ones(len(x)), np.log(x)])
    else:
        columns = np.vander(x, (degree if model == 'polynomial' else 1) + 1)
    weights = 1 / sigma if sigma is not None else np.ones(len(x))
    columns = columns * weights[:, None]
    scale = np.sqrt(np.sum(columns ** 2, axis=0))
    scale[scale == 0] = 1
    u, s, vt = np.linalg.svd(columns / scale, full_matrices=False)
    if s[-1] <= s[0] * len(x) * np.finfo(float).eps:
        raise UserError('these x values do not determine a %s fit; it needs more different x values' % model)
    if np.all(y == y[0]) and model in ('linear', 'polynomial'):
        params = np.zeros(columns.shape[1])
        params[-1] = y[0]
        if sigma is None:
            return params, np.zeros((len(params), len(params)))
        return params, (vt.T / s ** 2) @ vt / np.outer(scale, scale)
    params = vt.T @ ((u.T @ (y * weights)) / s) / scale
    cov = (vt.T / s ** 2) @ vt / np.outer(scale, scale)
    if sigma is None:
        cov = cov * np.sum((y - columns @ params) ** 2) / (len(x) - len(params))
    return params, cov


def _initial_guess(model, x, y):
    import numpy as np
    if model == 'exponential':
        if np.all(y > 0):
            b, ln_a = np.polyfit(x, np.log(y), 1)
            return [math.exp(ln_a), b]
        return [y[0] or 1.0, 0.0]
    if model == 'power':
        if np.all(x > 0) and np.all(y > 0):
            b, ln_a = np.polyfit(np.log(x), np.log(y), 1)
            return [math.exp(ln_a), b]
    return [1.0, 1.0]


def _sig(value, digits=6):
    return float('%.*g' % (digits, value))


def _number_text(value, pattern):
    try:
        finite = math.isfinite(value)
    except TypeError:
        finite = True
    return pattern % value if finite else 'not defined'


def _finite(value):
    """JSON cannot hold NaN or infinity: send null for those numbers."""
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, dict):
        return {key: _finite(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_finite(item) for item in value]
    return value


def _plain_equation(model, params, degree):
    def signed(value, text):
        return ('- ' if value < 0 else '+ ') + '%.6g%s' % (abs(value), text)
    if model == 'linear':
        return 'y = %.6g*x %s' % (params[0], signed(params[1], ''))
    if model == 'proportional':
        return 'y = %.6g*x' % params[0]
    if model == 'exponential':
        return 'y = %.6g*exp(%.6g*x)' % (params[0], params[1])
    if model == 'power':
        return 'y = %.6g*x^%.6g' % (params[0], params[1])
    if model == 'logarithmic':
        return 'y = %.6g %s' % (params[0], signed(params[1], '*ln(x)'))
    terms = []
    for k, value in zip(range(degree, -1, -1), params):
        power = '*x^%d' % k if k > 1 else ('*x' if k == 1 else '')
        terms.append(signed(value, power) if terms else '%.6g%s' % (value, power))
    return 'y = ' + ' '.join(terms)


def op_fit(req):
    import numpy as np
    from scipy import optimize, stats
    x = np.asarray(_floats(req.get('x') or [], 'x'))
    y = np.asarray(_floats(req.get('y') or [], 'y'))
    if len(x) != len(y) or len(x) < 2:
        raise UserError('fit needs x and y lists of the same length (at least 2 points)')
    model = req.get('model') or 'linear'
    degree = int(req.get('degree') or 2)
    if model == 'linear' and req.get('throughOrigin'):
        model = 'proportional'
    if model in ('power', 'logarithmic') and np.any(x <= 0):
        raise UserError('%s fits need every x > 0' % model)
    f, names, form = _fit_model(model, degree)
    if len(x) <= len(names):
        raise UserError('a %s fit has %d parameters and needs more than %d points' % (model, len(names), len(names)))
    sigma = None
    if req.get('yErr') is not None:
        sigma = np.asarray(_floats(req['yErr'], 'yErr'))
        if len(sigma) != len(y) or np.any(sigma <= 0):
            raise UserError('yErr needs one positive uncertainty per point')
    if model in ('exponential', 'power'):
        p0 = _initial_guess(model, x, y)
        try:
            params, cov = optimize.curve_fit(f, x, y, p0=p0, sigma=sigma, absolute_sigma=sigma is not None, maxfev=20000)
        except Exception as error:
            raise UserError('the %s fit did not converge: %s' % (model, error))
    else:
        params, cov = _least_squares(model, x, y, sigma, degree)
    errors = np.sqrt(np.clip(np.diag(cov), 0, None)) if np.all(np.isfinite(cov)) else [float('nan')] * len(params)
    fitted = f(x, *params)
    residuals = y - fitted
    ss_res = float(np.sum(residuals ** 2))
    ss_tot = float(np.sum((y - np.mean(y)) ** 2))
    r2 = 1 - ss_res / ss_tot if ss_tot > 0 else float('nan')
    dof = len(x) - len(params)
    rmse = math.sqrt(ss_res / dof) if dof > 0 else float('nan')
    t = stats.t.ppf(0.975, dof) if dof > 0 else float('nan')
    lines = ['Model: %s (%d points, %d degrees of freedom)' % (form, len(x), dof)]
    param_out = []
    for name, value, err in zip(names, params, errors):
        lines.append('%s = %s ± %s (standard error; 95%% CI ± %s)' % (
            name, _number_text(value, '%.6g'), _number_text(err, '%.2g'), _number_text(err * t, '%.2g')))
        param_out.append({'name': name, 'value': float(value), 'stderr': float(err)})
    lines.append('R² = %s%s' % (_number_text(r2, '%.6f'), ' (relative to the mean; the fit is forced through the origin)' if model == 'proportional' else ''))
    lines.append('Residual standard error = %s' % _number_text(rmse, '%.4g'))
    reply = {'params': param_out, 'r2': r2}
    if model == 'linear':
        if np.std(y) > 0:
            r = stats.pearsonr(x, y)
            lines.append('Pearson r = %s' % _number_text(r.statistic, '%.6f'))
        else:
            lines.append('Pearson r = not defined')
    if model == 'polynomial':
        terms = []
        for k, value in zip(range(degree, -1, -1), params):
            power = 'x^{%d}' % k if k > 1 else ('x' if k == 1 else '')
            terms.append('%.6g %s' % (value, power))
        latex = 'y = ' + ' + '.join(terms).replace('+ -', '- ')
    elif model == 'linear':
        latex = 'y = %.6g x %s %.6g' % (params[0], '-' if params[1] < 0 else '+', abs(params[1]))
    elif model == 'proportional':
        latex = 'y = %.6g x' % params[0]
    elif model == 'exponential':
        latex = 'y = %.6g e^{%.6g x}' % (params[0], params[1])
    elif model == 'power':
        latex = 'y = %.6g x^{%.6g}' % (params[0], params[1])
    else:
        latex = 'y = %.6g %s %.6g \\ln x' % (params[0], '-' if params[1] < 0 else '+', abs(params[1]))
    latex = latex.strip() + ',\\quad R^2 = ' + ('%.6f' % r2 if math.isfinite(r2) else '\\text{not defined}')
    lines.append('Equation: ' + _plain_equation(model, params, degree))
    predictions = []
    for value in req.get('predict') or []:
        predictions.append('x = %g → y = %.6g' % (value, float(f(np.asarray([float(value)]), *params)[0])))
    for value in req.get('inverse') or []:
        target = float(value)
        if model == 'linear' and params[0] != 0:
            xv = (target - params[1]) / params[0]
            # Uncertainty of x from a single y reading (standard calibration formula).
            sxx = float(np.sum((x - np.mean(x)) ** 2))
            sx = rmse / abs(params[0]) * math.sqrt(1 + 1 / len(x) + (target - np.mean(y)) ** 2 / (params[0] ** 2 * sxx))
            predictions.append('y = %g → x = %.6g ± %.2g (standard uncertainty of a single reading)' % (target, xv, sx))
        elif model == 'proportional' and params[0] != 0:
            predictions.append('y = %g → x = %.6g' % (target, target / params[0]))
        else:
            lo, hi = float(np.min(x)), float(np.max(x))
            grid = np.linspace(lo, hi, 2001)
            vals = f(grid, *params) - target
            roots = [optimize.brentq(lambda q: f(np.asarray([q]), *params)[0] - target, grid[i], grid[i + 1])
                     for i in range(len(grid) - 1) if np.sign(vals[i]) != np.sign(vals[i + 1])]
            predictions.append('y = %g → x = %s' % (target, ', '.join('%.6g' % r for r in roots) if roots else 'none in the data range'))
    if predictions:
        lines.append('Predictions:\n' + '\n'.join(predictions))
    files = []
    if req.get('plot', True):
        plt = _pyplot()
        fig, ax = plt.subplots()
        if sigma is not None:
            ax.errorbar(x, y, yerr=sigma, fmt='o', color=PALETTE[0], ecolor='#999999', elinewidth=1, capsize=3, label='data', zorder=3)
        else:
            ax.scatter(x, y, s=36, color=PALETTE[0], edgecolors='white', linewidths=0.8, label='data', zorder=3)
        lo, hi = float(np.min(x)), float(np.max(x))
        if model == 'proportional':
            lo = min(lo, 0.0)
        xs = np.linspace(lo, hi, 400)
        ax.plot(xs, f(xs, *params), color=PALETTE[1], label='$%s$' % latex.replace('\\quad', '\\ '))
        _set_ylim(ax, req)
        _decorate(ax, req, legend=True)
        files = _save(plt, fig, req, req.get('name') or 'fit')
    reply.update({'text': '\n'.join(lines), 'latex': latex, 'files': files})
    return reply


def op_equation(req):
    plt = _pyplot()
    text = (req.get('latex') or '').strip()
    if not text:
        raise UserError('equation needs latex, such as "E = mc^2"')
    if not text.startswith('$'):
        text = '$%s$' % text
    from matplotlib import mathtext
    fig = plt.figure(figsize=(0.01, 0.01))
    fig.text(0, 0, text, fontsize=req.get('fontsize') or 22, color='#191919')
    try:
        files = _save(plt, fig, dict(req, format=req.get('format')), req.get('name') or 'equation')
    except Exception as error:
        plt.close(fig)
        raise UserError('matplotlib mathtext could not render this (it supports a subset of LaTeX: no \\begin{...} environments or \\text with packages): %s' % error)
    return {'text': 'Rendered %s' % text, 'files': files}


OPS = {'sympy': op_sympy, 'units': op_units, 'constant': op_constant,
       'plot_function': op_plot_function, 'plot_data': op_plot_data,
       'fit': op_fit, 'equation': op_equation}


def main():
    request = json.loads(sys.stdin.read() or '{}')
    real_stdout = sys.stdout
    with contextlib.redirect_stdout(sys.stderr):
        try:
            reply = OPS[request['op']](request)
        except UserError as error:
            reply = {'error': str(error)}
        except KeyError as error:
            reply = {'error': 'unknown operation or missing field %s' % error}
        except Exception as error:
            reply = {'error': '%s: %s' % (type(error).__name__, error)}
    real_stdout.write('\n' + MARKER + json.dumps(_finite(reply), default=str) + '\n')
    real_stdout.flush()


main()
`
