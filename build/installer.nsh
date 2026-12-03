; Antes de instalar por cima (atualizacao) ou desinstalar: fecha o motor SIP.
; O baresip.exe roda como processo filho do app e, se ficar aberto (crash,
; app fechado a forca), trava os arquivos da pasta resources\engine.
; SEM /T: na atualizacao pelo app, o instalador e processo filho do app e o
; /T (arvore de processos) matava o proprio instalador junto.
!macro customInit
  nsExec::Exec 'taskkill /F /IM "ImpactOS Softphone.exe"'
  nsExec::Exec 'taskkill /F /IM baresip.exe'
  Sleep 800
!macroend

!macro customUnInit
  nsExec::Exec 'taskkill /F /IM "ImpactOS Softphone.exe"'
  nsExec::Exec 'taskkill /F /IM baresip.exe'
  Sleep 800
!macroend
