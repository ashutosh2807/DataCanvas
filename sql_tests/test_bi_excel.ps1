# Run on Windows with desktop Excel and the two synthetic Treasury downloads.
# Example: pwsh -File sql_tests/test_bi_excel.ps1 [formulas.xlsx] [values.xlsx]
param(
    [string]$FormulaPath = "$PSScriptRoot\..\bi-samples\Treasury-formulas.xlsx",
    [string]$ValuesPath = "$PSScriptRoot\..\bi-samples\Treasury-values.xlsx"
)

$ErrorActionPreference = 'Stop'

function Release-ExcelObject($Object) {
    if ($null -ne $Object) {
        [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($Object)
    }
}

function Assert-ExcelCell($Cell, $Address, [double]$Expected, [bool]$Formula) {
    $actual = $Cell.Value2
    if ($actual -isnot [double] -or $actual -ne $Expected -or $Cell.HasFormula -ne $Formula) {
        throw "$Address expected $Expected (HasFormula=$Formula), got '$($Cell.Text)' (HasFormula=$($Cell.HasFormula))."
    }
}

function Test-TreasuryExport($Excel, $Books, $Path, [bool]$Formulas) {
    Write-Output "Checking $Path"
    $book = $sheets = $summary = $detail = $null
    $b2 = $c2 = $d2 = $b4 = $c4 = $null
    try {
        # Disable link updates and open read-only. All edits are discarded.
        $book = $Books.Open($Path, 0, $true)
        if ($Excel.Calculation -ne -4105) { throw 'Expected automatic calculation.' }
        $sheets = $book.Worksheets
        $summary = $sheets.Item('Summary')
        $detail = $sheets.Item('Detail')
        $b2 = $summary.Range('B2')
        $c2 = $summary.Range('C2')
        $d2 = $summary.Range('D2')
        $b4 = $detail.Range('B4')
        $c4 = $detail.Range('C4')

        Assert-ExcelCell $b2 'Summary!B2' 2739 $Formulas
        Assert-ExcelCell $c2 'Summary!C2' 13483 $Formulas
        Assert-ExcelCell $d2 'Summary!D2' 5 $Formulas
        Assert-ExcelCell $b4 'Detail!B4' 2 $false
        Assert-ExcelCell $c4 'Detail!C4' 4232 $false

        # Never call Calculate(). The workbook must react to the edits itself.
        $b4.Value2 = [double]102
        $c4.Value2 = [double]5232
        $deadline = [DateTime]::UtcNow.AddSeconds(15)
        while ($Excel.CalculationState -ne 0) {
            if ([DateTime]::UtcNow -ge $deadline) { throw 'Excel recalculation timed out.' }
            Start-Sleep -Milliseconds 50
        }
        Assert-ExcelCell $b4 'Detail!B4' 102 $false
        Assert-ExcelCell $c4 'Detail!C4' 5232 $false
        if ($Formulas) {
            Assert-ExcelCell $b2 'Summary!B2' 2839 $true
            Assert-ExcelCell $c2 'Summary!C2' 14483 $true
        } else {
            Assert-ExcelCell $b2 'Summary!B2' 2739 $false
            Assert-ExcelCell $c2 'Summary!C2' 13483 $false
        }
        Assert-ExcelCell $d2 'Summary!D2' 5 $Formulas
        Write-Output "PASS after edits -> $($b2.Value2), $($c2.Value2), $($d2.Value2)"
    } finally {
        foreach ($item in @($c4, $b4, $d2, $c2, $b2, $detail, $summary, $sheets)) {
            Release-ExcelObject $item
        }
        if ($null -ne $book) {
            try { $book.Close($false) } finally { Release-ExcelObject $book }
        }
    }
}

$FormulaPath = (Resolve-Path -LiteralPath $FormulaPath).ProviderPath
$ValuesPath = (Resolve-Path -LiteralPath $ValuesPath).ProviderPath
$excel = $books = $null
try {
    $excel = New-Object -ComObject Excel.Application
    $excel.Visible = $false
    $excel.DisplayAlerts = $false
    $excel.EnableEvents = $false
    $excel.AutomationSecurity = 3 # msoAutomationSecurityForceDisable
    $books = $excel.Workbooks
    Test-TreasuryExport $excel $books $FormulaPath $true
    Test-TreasuryExport $excel $books $ValuesPath $false
} finally {
    Release-ExcelObject $books
    if ($null -ne $excel) {
        try { $excel.Quit() } finally { Release-ExcelObject $excel }
    }
}
