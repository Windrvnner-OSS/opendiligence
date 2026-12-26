Option Explicit
' Opens a workbook, runs each scenario from the unchanged model and writes what the outputs give.
Sub Run(folder As String)
  Dim same, groups(2000), from(2000), size(2000), g, gs, row(), sheetAt, ready
  Dim held(2000), helper(2000), first(2000), fresh(2000), now(2000), h, k, rounds, moved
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
  h = 0 : rounds = 0 : gs = 0 : ready = False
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
      Case "hold"
        ' The formula moves to the last column of its own row, and the cell keeps its saved value.
        held(h) = cell : first(h) = Val(p(3))
        helper(h) = doc.Sheets.getByName(p(1)).getCellByPosition(16383, cell.CellAddress.Row)
        If helper(h).Type <> com.sun.star.table.CellContentType.EMPTY Then helper(h) = doc.Sheets.getByName(p(1)).getCellByPosition(16383 - h, cell.CellAddress.Row)
        helper(h).Formula = cell.Formula
        cell.Value = first(h) : now(h) = first(h)
        h = h + 1
      Case "calc"
        If Not ready Then
          ready = True : i = 0
          Do While i < h
            g = i
            Do While g + 1 < h
              If held(g + 1).CellAddress.Sheet <> held(i).CellAddress.Sheet Or held(g + 1).CellAddress.Row <> held(i).CellAddress.Row Or held(g + 1).CellAddress.Column <> held(g).CellAddress.Column + 1 Then Exit Do
              g = g + 1
            Loop
            from(gs) = i : size(gs) = g - i + 1
            groups(gs) = held(i).Spreadsheet.getCellRangeByPosition(held(i).CellAddress.Column, held(i).CellAddress.Row, held(g).CellAddress.Column, held(i).CellAddress.Row)
            gs = gs + 1 : i = g + 1
          Loop
        End If
        For k = 1 To 200
          doc.calculate()
          rounds = rounds + 1
          moved = False
          For i = 0 To h - 1
            If helper(i).getError() <> 0 Then
              Print #2, "unsettled" & Chr(9) & held(i).AbsoluteName
              k = 999
              Exit For
            End If
            fresh(i) = helper(i).Value
          Next i
          If k < 999 Then
            For g = 0 To gs - 1
              same = True
              ReDim row(size(g) - 1)
              For i = 0 To size(g) - 1
                If Abs(fresh(from(g) + i) - now(from(g) + i)) > 1E-10 * (1 + Abs(fresh(from(g) + i))) Then same = False
                row(i) = fresh(from(g) + i)
              Next i
              If Not same Then
                For i = 0 To size(g) - 1 : now(from(g) + i) = row(i) : Next i
                groups(g).setDataArray(Array(row())) : moved = True
              End If
            Next g
          End If
          If Not moved Then Exit For
        Next k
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
        For g = 0 To gs - 1
          ReDim row(size(g) - 1)
          For i = 0 To size(g) - 1 : row(i) = first(from(g) + i) : now(from(g) + i) = row(i) : Next i
          groups(g).setDataArray(Array(row()))
        Next g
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
