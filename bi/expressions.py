"""A small, bounded report label language. Walk allowed syntax without evaluating Python."""
import ast
from calendar import monthrange
from datetime import date, datetime, timedelta
from decimal import Decimal, localcontext
from functools import lru_cache
import re

from django.core.exceptions import ValidationError


def names(labels, definitions):
    # A parameter's actual name always wins over aliases.
    result = {k.lstrip(":").casefold(): str(v) for k, v in labels.items()}
    aliases = {}
    for spec in definitions:
        if not isinstance(spec, dict) or not isinstance(spec.get("name"), str):
            raise ValidationError("Check the report parameter names.")
        key = spec["name"].casefold()
        if key not in result:
            continue
        alias = re.sub(r"\W+", "_", str(spec.get("alias", "")).strip()).strip("_").casefold()
        if alias:
            aliases.setdefault(alias, set()).add(key)
    for alias, keys in aliases.items():
        if len(keys) == 1:
            result.setdefault(alias, result[next(iter(keys))])
    for key in ("p_repdt", "repdt", "p_report_date", "reportdate"):
        if key in result:
            result.setdefault("report_date", result[key])
    return result


def typed(value):
    if re.fullmatch(r"\d\d-\d\d-\d{4}(?: \d\d:\d\d(?::\d\d)?)?", value):
        iso = value[6:10] + "-" + value[3:5] + "-" + value[:2] + value[10:]
        return date.fromisoformat(iso) if len(iso) == 10 else datetime.fromisoformat(iso)
    if re.fullmatch(r"[+-]?(?:0|[1-9]\d{0,159})(?:\.\d{1,160})?", value):
        return Decimal(value)
    return value


def display(value):
    if isinstance(value, datetime):
        return value.strftime("%d-%m-%Y %H:%M:%S")
    if isinstance(value, date):
        return value.strftime("%d-%m-%Y")
    if isinstance(value, Decimal):
        if value.adjusted() > 200 or value.adjusted() < -200:
            raise ValueError
        return format(value, "f")
    return str(value)


def days(n):
    if not isinstance(n, Decimal) or n != int(n) or abs(n) > 3652059:
        raise ValueError
    return timedelta(days=int(n))


def formatted(day, pattern):
    if not isinstance(day, date) or not isinstance(pattern, str) or len(pattern) > 64:
        raise ValueError
    parts = {"YYYY": "%Y", "YY": "%y", "MMMM": "%B", "MMM": "%b", "MM": "%m",
             "DD": "%d", "MON": "%b", "HH": "%H", "MI": "%M", "SS": "%S"}
    return re.sub(r"YYYY|YY|MMMM|MMM|MM|MON|DD|HH|MI|SS", lambda m: day.strftime(parts[m[0].upper()]),
                  pattern, flags=re.I)


def report_day(today):
    # Older label callers supply the default printed date. The renderer passes
    # the date itself so a display format such as "MMMM YYYY" never loses a day.
    return today if isinstance(today, date) else datetime.strptime(today, "%d %b %Y").date()


def date_token(value, offset, *, generated=False, pattern=None):
    """Resolve one date token without interpreting the supplied value as code."""
    if not offset and isinstance(value, str):
        return value
    try:
        day = report_day(value) if generated else typed(value)
        if not isinstance(day, date):
            raise ValueError
        if offset:
            amount = "".join(offset.split())
            if not re.fullmatch(r"[+-][0-9]{1,7}", amount):
                raise ValueError
            day += days(Decimal(amount))
        if pattern or generated:
            return formatted(day, pattern or "DD MMM YYYY")
        return display(day)
    except (ArithmeticError, TypeError, ValueError):
        raise ValidationError("Use a date and a whole number of days, for example {date-1}.") from None


@lru_cache(maxsize=256)
def parse(source):
    node = ast.parse(source, mode="eval")
    if sum(1 for _ in ast.walk(node)) > 64:
        raise ValueError
    return node.body


def evaluate(source, labels, today, page, *, date_format=None):
    def visit(node):
        if isinstance(node, ast.Name):
            key = node.id.casefold()
            if key == "page":
                return Decimal(page)
            if key == "date" and key not in labels:
                return report_day(today)
            return typed(labels[key])
        if isinstance(node, ast.Constant):
            if isinstance(node.value, str):
                node.value.encode("utf8")
                return node.value
            if type(node.value) in (int, float) and abs(node.value) < 1e120:
                return Decimal(str(node.value))
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
            return -visit(node.operand)
        if isinstance(node, ast.BinOp):
            a, b = visit(node.left), visit(node.right)
            if isinstance(node.op, ast.Add):
                if isinstance(a, date):
                    return a + days(b)
                if isinstance(a, str) and isinstance(b, str) and len(a) + len(b) > 4000:
                    raise ValueError
                return a + b
            if isinstance(node.op, ast.Sub):
                if isinstance(a, date):
                    return Decimal((a-b).days) if isinstance(b, date) else a - days(b)
                return a - b
            if isinstance(a, Decimal) and isinstance(b, Decimal):
                if isinstance(node.op, ast.Mult):
                    return a * b
                if isinstance(node.op, ast.Div):
                    return a / b
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and not node.keywords:
            fn = node.func.id.upper()
            args = [visit(arg) for arg in node.args]
            if fn == "TODAY" and not args:
                return report_day(today)
            if fn == "PARAM" and len(args) == 1 and isinstance(args[0], str):
                return typed(labels[args[0].lstrip(":").casefold()])
            if fn == "FORMAT" and len(args) == 2:
                return formatted(*args)
            if fn == "DATEADD" and len(args) == 2 and isinstance(args[0], date):
                return args[0] + days(args[1])
            if len(args) == 1:
                arg = args[0]
                if fn in ("UPPER", "LOWER", "TRIM"):
                    return {"UPPER": str.upper, "LOWER": str.lower, "TRIM": str.strip}[fn](display(arg))
                if isinstance(arg, date):
                    if fn in ("DAY", "MONTH", "YEAR"):
                        return Decimal(getattr(arg, fn.lower()))
                    if fn in ("MONTHSTART", "MONTHEND"):
                        return arg.replace(day=1 if fn == "MONTHSTART" else monthrange(arg.year, arg.month)[1])
        raise ValueError

    try:
        if len(source) > 300:
            raise ValueError
        with localcontext() as ctx:
            ctx.prec = 40
            ctx.Emax, ctx.Emin = 200, -200
            result = visit(parse(source.strip()))
            value = formatted(result, date_format) if date_format and isinstance(result, date) else display(result)
            if len(value) > 4000 or "\x00" in value:
                raise ValueError
            return value
    except (ArithmeticError, TypeError, ValueError, KeyError, SyntaxError, RecursionError):
        raise ValidationError(f"Check the parameter, function and arguments in [={source[:80]}].") from None
