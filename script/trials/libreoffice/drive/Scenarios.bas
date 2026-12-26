Option Explicit
' Opens a workbook, runs each scenario from the unchanged model and writes what the outputs give.
Sub Run(folder As String)
  Dim doc, cell, old(1000), at(1000), n, line, p, i, load(3) As New com.sun.star.beans.PropertyValue
  load(0).Name = "Hidden" : load(0).Value = True
  load(1).Name = "ReadOnly" : load(1).Value = False
  load(2).Name = "MacroExecutionMode" : load(2).Value = 0
  load(3).Name = "UpdateDocMode" : load(3).Value = 0
  On Error GoTo Failed
  Open folder & "/answer.txt" For Output As #2
  doc = StarDesktop.loadComponentFromURL(ConvertToURL(folder & "/model.xlsx"), "_blank", 0, load())
  doc.enableAutomaticCalculation(False)
  doc.IsIterationEnabled = True : doc.IterationCount = 1000 : doc.IterationEpsilon = 1E-9
  n = 0
  Open folder & "/request.txt" For Input As #1
  Do While Not Eof(1)
    Line Input #1, line
    If line <> "" Then
      p = Split(line, Chr(9))
      If UBound(p) > 1 Then cell = doc.Sheets.getByName(p(1)).getCellRangeByName(p(2))
      Select Case p(0)
      Case "set"
        at(n) = cell
        If cell.Type = com.sun.star.table.CellContentType.VALUE Then
          old(n) = Array("n", cell.Value)
        ElseIf cell.Type = com.sun.star.table.CellContentType.TEXT Then
          old(n) = Array("t", cell.String)
        Else
          old(n) = Array("f", cell.Formula)
        End If
        n = n + 1
        If p(3) = "n" Then cell.Value = Val(p(4)) Else cell.String = p(4)
      Case "calc"
        doc.calculate()
      Case "get"
        If cell.getError() <> 0 Then
          Print #2, "error" & Chr(9) & cell.String & Chr(9) & cell.getError()
        ElseIf cell.Type = com.sun.star.table.CellContentType.TEXT Then
          Print #2, "text" & Chr(9) & cell.String
        ElseIf cell.Type = com.sun.star.table.CellContentType.FORMULA And cell.FormulaResultType2 = com.sun.star.sheet.FormulaResult.STRING Then
          Print #2, "text" & Chr(9) & cell.String
        ElseIf cell.String = "TRUE" Or cell.String = "FALSE" Then
          Print #2, "bool" & Chr(9) & cell.String
        Else
          Print #2, "number" & Chr(9) & Trim(Str(cell.Value))
        End If
      Case "back"
        For i = n - 1 To 0 Step -1
          If old(i)(0) = "n" Then
            at(i).Value = old(i)(1)
          ElseIf old(i)(0) = "t" Then
            at(i).String = old(i)(1)
          Else
            at(i).Formula = old(i)(1)
          End If
        Next i
        n = 0
      End Select
    End If
  Loop
  Print #2, "done"
Failed:
  If Err <> 0 Then Print #2, "failed" & Chr(9) & Err & Chr(9) & Error$ & Chr(9) & Erl
  Close
  If Not IsNull(doc) And Not IsEmpty(doc) Then doc.close(True)
  StarDesktop.terminate()
End Sub
