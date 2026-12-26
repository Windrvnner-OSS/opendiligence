Option Explicit
' Opens a workbook, runs each scenario from the unchanged model and writes what the outputs give.
Sub Run(folder As String)
  Dim parser, off(2000), held(2000), helper(2000), first(2000), fresh(2000), now(2000), h, k, rounds, moved
  Dim doc, cell, old(1000), at(1000), n, line, p, i, load(3) As New com.sun.star.beans.PropertyValue
  load(0).Name = "Hidden" : load(0).Value = True
  load(1).Name = "ReadOnly" : load(1).Value = False
  load(2).Name = "MacroExecutionMode" : load(2).Value = 0
  load(3).Name = "UpdateDocMode" : load(3).Value = 0
  On Error GoTo Failed
  Open folder & "/answer.txt" For Output As #2
  doc = StarDesktop.loadComponentFromURL(ConvertToURL(folder & "/model.xlsx"), "_blank", 0, load())
  doc.enableAutomaticCalculation(False)
  doc.UndoManager.lock()
  doc.lockControllers()
  doc.addActionLock()
  doc.IsIterationEnabled = False
  h = 0 : rounds = 0
  parser = doc.createInstance("com.sun.star.sheet.FormulaParser")
  parser.CompileEnglish = True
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
        For i = 0 To h - 1
          If held(i).AbsoluteName = cell.AbsoluteName Then off(i) = True
        Next i
        If p(3) = "n" Then cell.Value = Val(p(4)) Else cell.String = p(4)
      Case "fix"
        parser.FormulaConvention = com.sun.star.sheet.AddressConvention.XL_OOX
        cell.setTokens(parser.parseFormula(p(3), cell.CellAddress))
      Case "array"
        doc.Sheets.getByName(p(1)).getCellRangeByName(p(2)).setArrayTokens(cell.getTokens())
      Case "hold"
        ' The formula moves to the last column of its own row, and the cell keeps its saved value.
        held(h) = cell : first(h) = Val(p(3))
        helper(h) = doc.Sheets.getByName(p(1)).getCellByPosition(16383, cell.CellAddress.Row)
        If helper(h).Type <> com.sun.star.table.CellContentType.EMPTY Then helper(h) = doc.Sheets.getByName(p(1)).getCellByPosition(16383 - h, cell.CellAddress.Row)
        helper(h).Formula = cell.Formula
        cell.Value = first(h) : now(h) = first(h)
        h = h + 1
      Case "calc"
        For k = 1 To 200
          doc.calculate()
          rounds = rounds + 1
          moved = False
          For i = 0 To h - 1
            If Not off(i) And helper(i).getError() <> 0 Then
              Print #2, "unsettled" & Chr(9) & held(i).AbsoluteName
              k = 999
              Exit For
            End If
            fresh(i) = helper(i).Value
          Next i
          If k < 999 Then
            For i = 0 To h - 1
              If Not off(i) And Abs(fresh(i) - now(i)) > 1E-10 * (1 + Abs(fresh(i))) Then
                now(i) = fresh(i) : held(i).Value = fresh(i) : moved = True
              End If
            Next i
          End If
          If Not moved Then Exit For
        Next k
        If k > 200 And k < 999 And h > 0 Then Print #2, "unsettled" & Chr(9) & held(0).AbsoluteName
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
        For i = 0 To h - 1 : held(i).Value = first(i) : now(i) = first(i) : off(i) = False : Next i
      End Select
    End If
  Loop
  Print #2, "rounds" & Chr(9) & rounds
  Print #2, "done"
Failed:
  If Err <> 0 Then Print #2, "failed" & Chr(9) & Err & Chr(9) & Error$ & Chr(9) & Erl
  Close
  If Not IsNull(doc) And Not IsEmpty(doc) Then doc.close(True)
  StarDesktop.terminate()
End Sub
