"""Test only. Rebuild the locally authored debt model in an empty Calc profile."""
from pathlib import Path
import sys

sys.path.insert(0, sys.argv[1])
import worker

with worker.office(Path.cwd()) as desktop:
    options = worker.properties(
        Hidden=True, Silent=True,
        MacroExecutionMode=worker.uno.getConstantByName("com.sun.star.document.MacroExecMode.NEVER_EXECUTE"),
        UpdateDocMode=worker.uno.getConstantByName("com.sun.star.document.UpdateDocMode.NO_UPDATE"))
    doc = desktop.loadComponentFromURL("private:factory/scalc", "_blank", 0, options)
    libraries = doc.BasicLibraries
    # Set RTL_TEXTENCODING_MS_1252. A new library otherwise exports project code page 0.
    worker.uno.invoke(libraries, "setPropertyValue", ("VBATextEncoding", worker.uno.Any("unsigned short", 1)))
    libraries.VBACompatibilityMode = True
    libraries.ProjectName = "VBAProject"
    libraries.createLibrary(libraries.ProjectName)
    libraries.loadLibrary(libraries.ProjectName)
    project = libraries.getByName(libraries.ProjectName)
    project.insertByName("Finance", """Option VBASupport 1
Option Explicit
Function SizeLoan() As Long
    Dim n As Long
    For n = 1 To 60
        Application.Calculate
        If Abs(Range("B5").Value - Range("B4").Value) < 0.0000001 Then
            SizeLoan = n - 1
            Exit Function
        End If
        Range("B4").Value = Range("B5").Value
    Next n
    SizeLoan = -1
End Function
""")
    info = worker.uno.createUnoStruct("com.sun.star.script.ModuleInfo")
    info.ModuleType = worker.uno.getConstantByName("com.sun.star.script.ModuleType.NORMAL")
    project.insertModuleInfo("Finance", info)
    project.insertByName("Report", """Option VBASupport 1
Option Explicit
Sub UpdateLoan()
    Call Finance.SizeLoan
End Sub
""")
    project.insertModuleInfo("Report", info)
    sheet = doc.Sheets[0]
    sheet.Name = "Loan"
    cell = sheet.getCellRangeByName
    for row, amount in enumerate([0.075, 1.3, 0.25, 350], 1):
        cell(f"B{row}").Value = amount
    for row, amount in enumerate([110, 120, 130, 140, 150], 12):
        cell(f"A{row}").Value = amount
        cell(f"B{row}").Formula = "=B4" if row == 12 else f"=D{row-1}"
        cell(f"C{row}").Formula = f"=(A{row}+$B$3*$B$1*B{row})/$B$2"
        cell(f"D{row}").Formula = f"=B{row}*(1+$B$1)-C{row}"
        cell(f"E{row}").Formula = f"=(A{row}+$B$3*$B$1*B{row})/C{row}"
    cell("B5").Formula = "=NPV(B1;C12:C16)"
    cell("B6").Formula = "=D16"
    doc.calculateAll()
    doc.storeToURL((Path.cwd() / "Loan.xlsm").as_uri(), worker.properties(FilterName="Calc MS Excel 2007 VBA XML"))
    doc.close(True)
