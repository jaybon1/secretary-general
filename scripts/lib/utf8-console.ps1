# PowerShell이 바깥 명령과 UTF-8로 주고받게 맞춘다. dot-source 하는 순간 맞춘다(common.ps1이 맨 앞에서 불러오고, common.ps1을 부르기 전에
# 한글을 내보내거나 common.ps1 없이 도는 스크립트는 이 파일을 직접 불러온다). 비서 스크립트가 인코딩을 맞추는 자리는 여기 하나다.
#
# Windows PowerShell 5.1은 잡아 읽는 바깥 명령(node·git·ssh 등)의 출력(변수, 파이프, 2>&1)을 [Console]::OutputEncoding으로 풀고,
# 바깥 명령의 표준입력에 넣는 글을 $OutputEncoding으로 바꾼다. 처음 값은 띄운 쪽 콘솔의 코드 페이지(한국어 Windows는 949)와 ASCII라,
# UTF-8로 쓰는 node의 한글 출력이 깨지고 node에 넣는 한글이 ?가 되며, 이 스크립트가 내보내는 한글(throw 오류 글 포함)도 UTF-8로 읽는
# 쪽(비서, node)에 깨진다. 화면(콘솔)에 바로 쓰는 출력은 원래 깨지지 않는다.
#
# 바깥 명령은 늘 UTF-8로 쓰게 하고(node는 원래 UTF-8, 외부 기기 기능이 원격에 보내는 PowerShell·Python은 그 기능의 원격 앞머리),
# 이쪽은 늘 UTF-8로 읽는다. 콘솔 코드 페이지를 짐작해 거기에 맞춰 쓰는 길은 두지 않는다(PowerShell이 이처럼 UTF-8로 읽을 때 거꾸로 깨진다).
# 콘솔 코드 페이지(chcp)는 바꾸지 않는다: [Console]::OutputEncoding을 바꿔도 콘솔 코드 페이지는 그대로라(949 콘솔에서 시험) 이 스크립트를
# 띄운 창과 그 창의 다른 프로그램은 영향을 받지 않는다. chcp를 바꾸면 스크립트가 끝난 뒤에도 그 창에 남는다.
function Use-Utf8Console {
  $utf8 = New-Object Text.UTF8Encoding $false
  $global:OutputEncoding = $utf8
  try { [Console]::OutputEncoding = $utf8 } catch {}
  $utf8
}
$null = Use-Utf8Console
