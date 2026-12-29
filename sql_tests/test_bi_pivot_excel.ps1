# Run on Windows with desktop Excel and the synthetic Branches pivot download.
# Example: pwsh -File sql_tests/test_bi_pivot_excel.ps1 [Branch-pivot.xlsx]
param([string]$Path = "$PSScriptRoot\..\bi-samples\Branch-pivot.xlsx")

$ErrorActionPreference = 'Stop'

function Release-ExcelObject($Object) {
    if ($null -ne $Object) {
        [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($Object)
    }
}

function Assert-PivotGrid($Excel, $Grid, $Expected) {
    # Wait for automatic calculation. Never force it with Calculate().
    $deadline = [DateTime]::UtcNow.AddSeconds(15)
    while ($Excel.CalculationState -ne 0) {
        if ([DateTime]::UtcNow -ge $deadline) { throw 'Excel recalculation timed out.' }
        Start-Sleep -Milliseconds 50
    }
    if ($Grid.HasFormula -ne $true) { throw 'Expected formulas throughout Pivot!A1:D5.' }
    $actual = $Grid.Value2
    for ($r = 1; $r -le $Expected.Count; $r++) {
        for ($c = 1; $c -le 4; $c++) {
            $value = $actual[$r, $c]
            $want = $Expected[$r - 1][$c - 1]
            if ($value -cne $want -or ($want -is [int] -and $value -isnot [double])) {
                $letter = 'ABCD'[$c - 1]
                throw "Pivot!$letter$r expected '$want', got '$value'."
            }
        }
    }
}

$Path = (Resolve-Path -LiteralPath $Path).ProviderPath
$excel = $books = $book = $sheets = $branches = $pivot = $grid = $a3 = $b3 = $d3 = $null
$isolated = $false
try {
    $excel = New-Object -ComObject Excel.Application
    $books = $excel.Workbooks
    if ($excel.Visible -or $books.Count -ne 0) { throw 'Expected a new hidden Excel instance.' }
    $isolated = $true
    $excel.DisplayAlerts = $false
    $excel.EnableEvents = $false
    $excel.AutomationSecurity = 3 # msoAutomationSecurityForceDisable
    $book = $books.Open($Path, 0, $true) # disable link updates, open read-only
    if ($excel.Calculation -ne -4105) { throw 'Expected automatic calculation.' }
    $sheets = $book.Worksheets
    $branches = $sheets.Item('Branches')
    $pivot = $sheets.Item('Pivot')
    $grid = $pivot.Range('A1:D5')
    $a3 = $branches.Range('A3')
    $b3 = $branches.Range('B3')
    $d3 = $branches.Range('D3')

    $expected = @(
        @('Branch', 'Foreign exchange', 'Settlement', 'Clearing'),
        @('Mumbai', 4200, 5200, 3400),
        @('Delhi', 1800, 2110, 3110),
        @('Kolkata', 1250, 1950, 790),
        @('Bengaluru', 1950, 2570, 1620)
    )
    Assert-PivotGrid $excel $grid $expected
    $d3.Value2 = [double]4300
    $expected[1][1] = 4300
    Assert-PivotGrid $excel $grid $expected

    # Moving the first record changes both totals and first-seen label order.
    $a3.Value2 = 'Delhi'
    $expected = @(
        @('Branch', 'Foreign exchange', 'Settlement', 'Clearing'),
        @('Delhi', 6100, 2110, 3110),
        @('Kolkata', 1250, 1950, 790),
        @('Bengaluru', 1950, 2570, 1620),
        @('Mumbai', 0, 5200, 3400)
    )
    Assert-PivotGrid $excel $grid $expected
    $b3.Value2 = 'Settlement'
    $expected = @(
        @('Branch', 'Settlement', 'Foreign exchange', 'Clearing'),
        @('Delhi', 6410, 1800, 3110),
        @('Kolkata', 1950, 1250, 790),
        @('Bengaluru', 2570, 1950, 1620),
        @('Mumbai', 5200, 0, 3400)
    )
    Assert-PivotGrid $excel $grid $expected
    $a3.Value2 = 'Pune'
    Assert-PivotGrid $excel $grid @(
        @('Rebuild groups', 'Settlement', 'Foreign exchange', 'Clearing'),
        @('Pune', 4300, 0, 0),
        @('Delhi', 2110, 1800, 3110),
        @('Kolkata', 1950, 1250, 790),
        @('Bengaluru', 2570, 1950, 1620)
    )
    $a3.Value2 = 'Delhi'
    Assert-PivotGrid $excel $grid $expected
    $b3.Value2 = 'Loans'
    Assert-PivotGrid $excel $grid @(
        @('Rebuild groups', 'Loans', 'Settlement', 'Foreign exchange'),
        @('Delhi', 4300, 2110, 1800),
        @('Kolkata', 0, 1950, 1250),
        @('Bengaluru', 0, 2570, 1950),
        @('Mumbai', 0, 5200, 0)
    )
    $b3.Value2 = 'Settlement'
    Assert-PivotGrid $excel $grid $expected
    Write-Output 'PASS: Pivot recalculated amounts, row and column membership, and overflow warning.'
} finally {
    foreach ($item in @($d3, $b3, $a3, $grid, $pivot, $branches, $sheets)) {
        Release-ExcelObject $item
    }
    if ($null -ne $book) {
        try { $book.Close($false) } finally { Release-ExcelObject $book }
    }
    Release-ExcelObject $books
    if ($null -ne $excel) {
        try { if ($isolated) { $excel.Quit() } } finally { Release-ExcelObject $excel }
    }
}
