/**
 * Node가 만들어 띄우는 인라인 PowerShell(-EncodedCommand, -Command, ssh로 보내는 글)의 맨 앞에 두는 인코딩 한 줄. PowerShell 스크립트 쪽의
 * scripts/lib/utf8-console.ps1과 같은 뜻이다: [Console]::OutputEncoding(PowerShell이 내보내는 글과 잡아 읽는 바깥 명령 출력)과
 * $OutputEncoding(바깥 명령의 표준입력에 넣는 글)을 BOM 없는 UTF-8로 하고, 콘솔 코드 페이지(chcp)는 바꾸지 않는다. 까닭은 그 파일 머리말에 있다.
 *
 * 인라인 글은 .ps1 파일이 아니라 utf8-console.ps1을 dot-source 할 수 없으므로(띄운 곳에 비서 폴더가 없을 수도 있다: ssh로 다른 PC에 보내는 글)
 * 이 상수를 넣는다. 한 줄이라 ';'로 잇든 줄바꿈으로 잇든 그대로 쓸 수 있다(쓰는 곳은 PS_UTF8_OUTPUT으로 찾는다). 다른 인코딩 줄을 Node 코드에
 * 따로 적으면 test/ps1-syntax.test.ts가 막는다. utf8-console.ps1과 같은 값이 되는지는 test/ps1-syntax.test.ts가 949로 시작한 PowerShell에서 둘을 돌려 대조한다.
 */
export const PS_UTF8_OUTPUT = '$global:OutputEncoding = New-Object Text.UTF8Encoding $false; try { [Console]::OutputEncoding = $global:OutputEncoding } catch {}';
