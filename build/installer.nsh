; Antes de instalar por cima (atualizacao) ou desinstalar: fecha o motor SIP.
; O baresip.exe roda como processo filho do app e, se ficar aberto (crash,
; app fechado a forca), trava os arquivos da pasta resources\engine.
!macro customInit
  nsExec::Exec 'taskkill /F /T /IM "ImpactOS Softphone.exe"'
  nsExec::Exec 'taskkill /F /IM baresip.exe'
  Sleep 800
!macroend

!macro customUnInit
  nsExec::Exec 'taskkill /F /T /IM "ImpactOS Softphone.exe"'
  nsExec::Exec 'taskkill /F /IM baresip.exe'
  Sleep 800
!macroend
