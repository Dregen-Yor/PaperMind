!macro paperMindAdd EXT
  WriteRegStr SHCTX "Software\Classes\.${EXT}\OpenWithProgids" "PaperMind.Document" ""
!macroend

!macro paperMindRemove EXT
  DeleteRegValue SHCTX "Software\Classes\.${EXT}\OpenWithProgids" "PaperMind.Document"
!macroend

!macro customInstall
  WriteRegStr SHCTX "Software\Classes\PaperMind.Document" "" "PaperMind Document"
  WriteRegStr SHCTX "Software\Classes\PaperMind.Document\DefaultIcon" "" '"$appExe",0'
  WriteRegStr SHCTX "Software\Classes\PaperMind.Document\shell\open\command" "" '"$appExe" --papermind-open "%1"'
  !insertmacro paperMindAdd pdf
  !insertmacro paperMindAdd docx
  !insertmacro paperMindAdd md
  !insertmacro paperMindAdd markdown
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro customUnInstall
  !insertmacro paperMindRemove pdf
  !insertmacro paperMindRemove docx
  !insertmacro paperMindRemove md
  !insertmacro paperMindRemove markdown
  DeleteRegKey SHCTX "Software\Classes\PaperMind.Document"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend
