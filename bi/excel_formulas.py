"""Compile only explicit worksheet formulas with references inside this workbook."""

import re

from django.core.exceptions import ValidationError

from .workbook import cell_position, check_size

# Keep this list explicit. Unknown functions, names, external links and macros
# must never become executable just because a client sends a formulas map.
_STANDARD = frozenset("""
ABS ACOS ACOSH ADDRESS AND ASIN ASINH ATAN ATAN2 ATANH AVEDEV AVERAGE AVERAGEA AVERAGEIF AVERAGEIFS
BESSELI BESSELJ BESSELK BESSELY BETADIST BETAINV BIN2DEC BIN2HEX BIN2OCT BINOMDIST CEILING CHAR
CHIDIST CHIINV CHITEST CHOOSE CLEAN CODE COLUMN COLUMNS COMBIN COMPLEX CONCATENATE CONFIDENCE CORREL
COS COSH COUNT COUNTA COUNTBLANK COUNTIF COUNTIFS COVAR CRITBINOM CUMIPMT CUMPRINC DATE DATEDIF
DATEVALUE DAVERAGE DAY DAYS360 DB DCOUNT DCOUNTA DDB DEC2BIN DEC2HEX DEC2OCT DEGREES DELTA DEVSQ
DGET DMAX DMIN DOLLARDE DOLLARFR DPRODUCT DSTDEV DSTDEVP DSUM DVAR DVARP EDATE EFFECT EOMONTH ERF
ERFC EVEN EXACT EXP EXPONDIST FACT FACTDOUBLE FALSE FDIST FIND FINV FISHER FISHERINV FLOOR FTEST FV
FVSCHEDULE GAMMADIST GAMMAINV GAMMALN GCD GEOMEAN HARMEAN HEX2BIN HEX2DEC HEX2OCT HLOOKUP HOUR
HYPGEOMDIST IF IFERROR IMABS IMAGINARY IMARGUMENT IMCONJUGATE IMCOS IMDIV IMEXP IMLN IMLOG10 IMLOG2
IMPOWER IMPRODUCT IMREAL IMSIN IMSQRT IMSUB IMSUM INDEX INT IPMT IRR ISBLANK ISERR ISERROR ISEVEN
ISLOGICAL ISNA ISNONTEXT ISNUMBER ISO.CEILING ISODD ISPMT ISREF ISTEXT LARGE LCM LEFT LEN LN LOG
LOG10 LOGINV LOGNORMDIST LOWER MATCH MAX MAXA MEDIAN MID MIN MINA MINUTE MIRR MMULT MOD MONTH MROUND
MULTINOMIAL N NA NEGBINOMDIST NETWORKDAYS NETWORKDAYS.INTL NOMINAL NORMDIST NORMINV NORMSDIST
NORMSINV NOT NOW NPER NPV OCT2BIN OCT2DEC OCT2HEX ODD OFFSET OR PEARSON PERCENTILE PI PMT POISSON
POWER PPMT PRODUCT PROPER PV QUARTILE QUOTIENT RADIANS RAND RANDBETWEEN RATE REPLACE REPT RIGHT
ROMAN ROUND ROUNDDOWN ROUNDUP ROW ROWS RSQ SEARCH SECOND SERIESSUM SIGN SIN SINH SKEW SLN SLOPE
SMALL SQRT SQRTPI STANDARDIZE STDEV STDEVA STDEVP STDEVPA STEYX SUBSTITUTE SUBTOTAL SUM SUMIF SUMIFS
SUMPRODUCT SUMSQ SUMX2MY2 SUMX2PY2 SUMXMY2 SYD T TAN TANH TBILLEQ TBILLPRICE TBILLYIELD TDIST TEXT
TIME TIMEVALUE TINV TODAY TRANSPOSE TRIM TRUE TRUNC TTEST UPPER VALUE VAR VARA VARP VARPA VLOOKUP
WEEKDAY WEEKNUM WEIBULL WORKDAY WORKDAY.INTL XIRR XNPV YEAR YEARFRAC ZTEST
""".split())
_FUTURE = frozenset("""
ACOT ACOTH ARABIC BASE BETA.DIST BETA.INV BINOM.DIST BINOM.INV BITAND BITLSHIFT BITOR BITRSHIFT
BITXOR CEILING.MATH CEILING.PRECISE CHISQ.DIST CHISQ.DIST.RT CHISQ.INV CHISQ.INV.RT CHISQ.TEST
COMBINA CONCAT CONFIDENCE.NORM CONFIDENCE.T COT COTH COVARIANCE.P COVARIANCE.S CSC CSCH DAYS DECIMAL
EXPON.DIST F.DIST F.DIST.RT F.INV F.INV.RT F.TEST FILTER FLOOR.MATH FLOOR.PRECISE FORMULATEXT GAMMA
GAMMA.DIST GAMMA.INV GAMMALN.PRECISE GAUSS HSTACK HYPGEOM.DIST IFNA IFS IMCOSH IMCOT IMCSC IMCSCH
IMSEC IMSECH IMSINH IMTAN ISFORMULA ISOWEEKNUM LOGNORM.DIST LOGNORM.INV MAXIFS MINIFS NEGBINOM.DIST
NORM.DIST NORM.INV NORM.S.DIST NORM.S.INV PDURATION PERCENTILE.EXC PERCENTILE.INC PHI POISSON.DIST
QUARTILE.EXC QUARTILE.INC RRI SEC SECH SEQUENCE SHEET SHEETS SKEW.P SORT STDEV.P STDEV.S SWITCH
T.DIST T.DIST.2T T.DIST.RT T.INV T.INV.2T T.TEST TEXTJOIN UNICHAR UNICODE UNIQUE VAR.P VAR.S VSTACK
WEIBULL.DIST XLOOKUP XOR Z.TEST
""".split())
_ALIAS = {"COVARIANCES": "COVARIANCE.S", "COVARIANCEP": "COVARIANCE.P", "VARS": "VAR.S",
          "POISSONDIST": "POISSON.DIST", "LOGNORMINV": "LOGNORM.INV", "WEIBULLDIST": "WEIBULL.DIST",
          "STDEVS": "STDEV.S", "SKEWP": "SKEW.P", "TDIST2T": "T.DIST.2T", "TINV2T": "T.INV.2T"}
_REF = re.compile(
    r"(?:(?:'((?:[^']|'')+)'|([\w.]+))!)?"
    r"(\$?[A-Za-z]{1,3}\$?[1-9]\d{0,6}(?::\$?[A-Za-z]{1,3}\$?[1-9]\d{0,6})?"
    r"|\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}|\$?[1-9]\d{0,6}:\$?[1-9]\d{0,6})"
)


def _compile(source, names, *, summary=False):
    from openpyxl.formula.tokenizer import Tokenizer, TokenizerError
    from openpyxl.utils.cell import column_index_from_string
    if (not isinstance(source, str) or not source.startswith("=") or not 2 <= len(source) <= 8192
            or re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", source)):
        raise ValueError("Invalid or oversized formula")
    try:
        tokens = Tokenizer(source).items
    except (TokenizerError, IndexError, KeyError) as exc:
        raise ValueError("Invalid formula syntax") from exc
    output, stack = [], []
    needs_operand = True
    for t in tokens:
        value = t.value
        if t.type == "WHITE-SPACE":
            output.append(value)
            continue
        if not needs_operand and (t.subtype == "OPEN" or t.type == "OPERAND"):
            raise ValueError("Missing operator")
        if needs_operand and t.type in ("OPERATOR-INFIX", "OPERATOR-POSTFIX"):
            raise ValueError("Missing operand")
        if t.subtype == "OPEN":
            if len(stack) >= 64:
                raise ValueError("Too many nested formulas")
            stack.append([t.type, 0, None])
            if t.type == "FUNC":
                fn = value[:-1].upper()
                fn = _ALIAS.get(fn, fn)
                stack[-1][2] = fn
                if fn in _FUTURE:
                    value = ("_xlfn._xlws." if fn in ("FILTER", "SORT") else "_xlfn.") + fn + "("
                elif fn in _STANDARD or (summary and fn == "ARRAY_CONSTRAIN"):
                    value = fn + "("
                else:
                    raise ValueError("Unsupported Excel function " + fn[:40])
        elif t.subtype == "CLOSE":
            if needs_operand and output and output[-1].strip() in ("+", "-", "/", "*", "^", "&", "=", "<>", "<", ">", "<=", ">="):
                raise ValueError("Missing operand")
            if not stack or stack.pop()[0] != t.type:
                raise ValueError("Unmatched brackets")
        elif t.type == "OPERAND":
            if t.subtype == "RANGE":
                ref = _REF.fullmatch(value)
                if not ref:
                    raise ValueError("Only cell references inside this workbook are supported")
                sheet = ref[1].replace("''", "'") if ref[1] else ref[2]
                if sheet and sheet.casefold() not in names:
                    raise ValueError("Unknown worksheet")
                for endpoint in ref[3].replace("$", "").split(":"):
                    col, row = re.fullmatch(r"([A-Za-z]*)(\d*)", endpoint).groups()
                    if (col and column_index_from_string(col) > 16384) or (row and int(row) > 1048576):
                        raise ValueError("Reference outside Excel's worksheet limits")
            elif t.subtype == "TEXT":
                if not re.fullmatch(r'"(?:[^"]|"")*"', value) or len(value[1:-1].replace('""', '"')) > 255:
                    raise ValueError("Use shorter text inside the formula")
            elif t.subtype == "NUMBER":
                if not re.fullmatch(r"(?:\d+\.?\d*|\.\d+)(?:[Ee][-+]?\d+)?", value):
                    raise ValueError("Invalid number")
            elif t.subtype != "LOGICAL":
                raise ValueError("Check the formula references")
        elif t.type == "SEP":
            if not stack or (value == ";" and stack[-1][0] != "ARRAY"):
                raise ValueError("Invalid argument separator")
            stack[-1][1] += 1
            if stack[-1][0] == "FUNC" and stack[-1][1] >= 255:
                raise ValueError("Too many Excel function arguments")
            if not summary and stack[-1][1] >= 2 and stack[-1][2] == "FILTER":
                raise ValueError("Use one combined condition in Excel FILTER")
        elif t.type != "WHITE-SPACE" and value not in (
                "+", "-", "/", "*", "^", "%", "&", "=", "<>", "<", ">", "<=", ">="):
            raise ValueError("Unsupported expression")
        needs_operand = t.subtype == "OPEN" or t.type in ("SEP", "OPERATOR-INFIX", "OPERATOR-PREFIX")
        output.append(value)
    result = "".join(output).strip()
    if stack or needs_operand or not result or len(result) > 8191:
        raise ValueError("Invalid or oversized formula")
    # Keep the writer from interpreting a final array literal as CSE braces.
    return "=" + ("(" + result + ")" if result.endswith("}") else result)


def prepare(tab, names):
    """Return instructions keyed by cell. Never derive a formula from a result."""
    cells, spills = tab.get("formulas", {}), tab.get("spills", {})
    if not isinstance(cells, dict) or not isinstance(spills, dict) or not spills.keys() <= cells.keys():
        raise ValidationError("Invalid worksheet formulas.")
    check_size([cells, spills], 6 * 1024**2)
    values = tab["values"]
    def coords(addr):
        r, c = cell_position(addr)
        if r > len(values) or c > len(values[0]):
            raise ValidationError("Formula outside the exported worksheet.")
        return r - 1, c - 1

    instructions = {}
    address = ""
    try:
        for address, source in cells.items():
            coords(address)
            instructions[address] = (_compile(source, names, summary=True), None, False)
        converted = {}
        if any("ARRAY_CONSTRAIN(" in s for s in cells.values()):
            from .excel_summary import translate
            converted = translate(cells, values)
        for address, (source, classic) in converted.items():
            coords(address)
            if source is None:
                instructions.pop(address, None)
            else:
                instructions[address] = (_compile(source, names), None, classic)
        for address, source in cells.items():
            if address in converted:
                continue
            formula = _compile(source, names) if "ARRAY_CONSTRAIN" in source.upper() or "FILTER(" in source.upper() else instructions[address][0]
            end = None
            if address in spills:
                start, sep, last = str(spills[address]).partition(":")
                if not sep or start != address:
                    raise ValueError("Invalid array bounds")
                r, c = coords(start)
                end = coords(last)
                if end[0] < r or end[1] < c:
                    raise ValueError("Invalid array bounds")
            instructions[address] = (formula, end, False)
    except ValueError as exc:
        raise ValidationError(f"{tab['name']}!{address} · {exc}. Fix the cell or download values only.") from exc
    return instructions
