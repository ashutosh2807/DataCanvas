"""Small, editable sample using the same dataset and workbook APIs as user reports."""
from .datasets import create_dataset
from .models import DatasetVersion


def daily_report(owner, created):
    """A private, fully editable month with both target outcomes and a daily summary."""
    rows = [["Report date", "Branch", "Settled", "Target", "Difference", "Status"]]
    branches = ("Delhi", "Mumbai", "Chennai", "Pune", "Kolkata")
    for day in range(1, 32):
        for i, branch in enumerate(branches):
            target = 4500 + 280 * i
            difference = ((day * 7 + i * 9) % 23 - 10) * 35
            rows.append([f"2026-12-{day:02d}", branch, target + difference, target, difference,
                         "On target" if difference >= 0 else "Review"])
    dataset = create_dataset(owner, {"name": "Branch targets · Example", "source": {"kind": "matrix", "data": rows}})
    created.append(DatasetVersion.objects.get(dataset_id=dataset["id"], version=1))
    rules = [
        {"column": 4, "op": op, "value": "0", "value2": "", "target": "row",
         "bg": bg, "color": color, "bold": False}
        for op, bg, color in [("gte", "#D9F3E6", "#0C5635"), ("lt", "#FDE2E0", "#8D2424")]
    ]
    return {
        "name": "Branch targets · Example", "source": {"kind": "dataset"},
        "parameters": [{"name": "p_repdt", "alias": "Settlement date", "default": "2026-12-21",
                        "type": "date", "block": "0", "column": "Report date"}],
        "book": {"sheets": [
            {"name": "Branches", "blocks": [{"id": dataset["id"], "anchor": "A1", "title": "Branch results",
                                             "bindingId": "branch-results", "limit": 100, "paged": True}]},
            {"name": "Summary", "sheet": {"cells": {
                "A1": "Report date", "B1": "Settled", "C1": "Target", "D1": "Net difference",
                "A2": '=REPORTPARAM("p_repdt")', "B2": "=SUM(Branches!C3:C7)",
                "C2": "=SUM(Branches!D3:D7)", "D2": "=B2-C2",
            }}},
        ]},
        "page": {"print": {
            "title": "Branch settlements", "subtitle": "Daily performance  /  :p_repdt",
            "footer": "Illustrative data    /    Branch operations", "orientation": "landscape",
            "accent": "#17496A", "heading": {
                "headerFill": True, "headerBackground": "#133A56", "headerLine": False,
                "dateText": "DECEMBER  2026", "dateColor": "#D1EEF1", "dateWidth": 125,
                "titleColor": "#FFFFFF", "subtitleColor": "#D1EEF1", "dateFormat": "DD MMM YYYY",
                "rangeText": "Performance from {from} to {to}", "rangePosition": "replace",
            },
            "sections": [
                {"title": "Results by branch", "sheet": 0, "bindingId": "branch-results",
                 "tableStyle": {"rules": rules, "labels": {"4": "Over / under target"}}},
                {"title": "Daily totals", "sheet": 1, "range": "A1:D2"},
            ],
        }},
    }


def treasury_report(owner, created):
    def table(title, anchor, rows):
        dataset = create_dataset(owner, {"name": title, "source": {"kind": "matrix", "data": rows}})
        created.append(DatasetVersion.objects.get(dataset_id=dataset["id"], version=1))
        return {"id": dataset["id"], "title": title, "anchor": anchor, "offset": 0, "limit": 100}

    accounts = table("Nostro accounting", "J9", [
        ["No.", "Account name", "Currency"],
        [1, "Atlantic Clearing", "USD"], [2, "Central Treasury", "GBP"],
        [3, "Meridian Trade", "EUR"], [4, "Pacific Settlement", "JPY"],
        [5, "Gulf Operations", "AED"],
    ])
    holds = table("R9 Hold", "A2", [
        ["Report date", "Records", "Transactions"],
        ["21 Dec 2026", 2, 4232], ["22 Dec 2026", 2343, 1234], ["23 Dec 2026", 12, 3342],
        ["24 Dec 2026", 23, 435], ["25 Dec 2026", 144, 1510], ["26 Dec 2026", 90, 806],
        ["27 Dec 2026", 125, 1924],
    ])
    summary = {"cells": {
        "A1": "Period", "B1": "Total records", "C1": "Transactions", "D1": "Accounts",
        "A2": "21–27 Dec", "B2": "=SUM(Detail!B4:B10)", "C2": "=SUM(Detail!C4:C10)",
        "D2": "=COUNT(Detail!J11:J15)",
    }}
    layout = {
        "title": "Treasury operations",
        "subtitle": "21–27 December 2026 / Weekly reconciliation / Illustrative data",
        "footer": "Operations / Weekly review",
        "orientation": "landscape", "density": "normal", "accent": "#175950",
        "sections": [
            {"title": holds["title"], "sheet": 0, "range": "A3:C10", "total": True},
            {"title": accounts["title"], "sheet": 0, "range": "J10:L15", "position": "beside"},
            {"title": "Weekly reconciliation", "sheet": 1, "range": "A1:D2"},
        ],
    }
    return {
        "name": layout["title"], "source": {"kind": "dataset"},
        "book": {"sheets": [
            {"name": "Detail", "blocks": [holds, accounts]},
            {"name": "Summary", "sheet": summary},
        ]},
        "page": {"print": layout},
    }
