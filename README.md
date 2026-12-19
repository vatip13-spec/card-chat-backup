# 카드캡쳐실리 백업·복원

SillyTavern의 캐릭터 카드, 채팅, 로어북, 페르소나를 카드캡쳐 실리와 함께 백업·복원할 수 있도록 돕는 확장입니다. **화면 확장과 서버 플러그인을 각각 설치해 주세요.**

## 1. 화면 확장 설치

SillyTavern의 **확장 → 확장 설치**에서 아래 저장소 주소를 입력합니다.

```text
https://github.com/vatip13-spec/card-chat-backup
```

## 2. 서버 플러그인 설치 (Termux)

SillyTavern을 종료한 뒤 Termux에서 다음 명령을 차례대로 실행합니다.

```bash
pkg install git -y
git clone https://github.com/vatip13-spec/card-chat-backup.git ~/cardcaptor-backup-installer
bash ~/cardcaptor-backup-installer/install.sh
```

기본 경로는 `~/SillyTavern`입니다. 다른 경로에 설치한 경우 마지막 명령에 실제 경로를 지정하세요.

```bash
bash ~/cardcaptor-backup-installer/install.sh "$HOME/다른경로/SillyTavern"
```

SillyTavern 폴더의 `config.yaml`에서 `enableServerPlugins: true`를 확인하고, SillyTavern을 재시작한 뒤 브라우저를 새로고침합니다. 스크립트는 설정 파일을 변경하지 않습니다.

## 업데이트

화면 확장은 SillyTavern의 확장 관리 메뉴에서 업데이트합니다. **서버 플러그인은 자동으로 함께 업데이트되지 않으므로**, Termux에서 아래 명령을 실행하고 SillyTavern을 재시작하세요.

```bash
git -C ~/cardcaptor-backup-installer pull --ff-only
bash ~/cardcaptor-backup-installer/install.sh
```

SillyTavern이 기본 경로가 아니라면 `bash` 명령에 설치 경로를 추가하세요. 스크립트는 서버 플러그인 파일을 덮어쓰며 확장 설치 폴더와 설정은 변경하지 않습니다.
