# Tandem

[English](README.md)

Tandem 是一層有人看管的工作區，讓程式代理（coding agent）在 Omarchy／Hyprland
桌面上跟你並肩工作。它是一支以 Bun 執行的 TypeScript 程式 `bin/tandem`，同時提供
命令列與 MCP 伺服器（`tandem mcp`）。代理可以透過它開視窗、找視窗、排版、截圖、
送按鍵，但只限它自己開的視窗，或是你親手交給它的視窗，而且一律受你的核准與急停
組合鍵管轄。需要滑鼠的圖形介面工作，則放在代理自己的第二座位上做，你的游標和鍵盤
始終歸你。

這是個人用的軟體，但照可以公開發布的標準來寫。採 CC0 1.0 公眾領域貢獻宣告，見 [LICENSE](LICENSE)。

## 四個介面

```
  你                                        代理（任何 harness）
   |                                              |
   | 按住／放開 F8                                | tandem <command>  或  tandem mcp
   v                                              v
+-------------------------------+     +-----------------------------------------+
| 1. 前門                       |     | 2. 主機視窗（Hyprland）                 |
|    tandem listen / tandem say |     |    windows、wait、open、arrange、       |
|    voxtype 語音轉寫           |     |    look、key、close、return             |
|    -> 即時指令，或            |     |    只限 Tandem 開的視窗，或你用         |
|    -> 交給 Rex 工作階段       |     |    SUPER+CTRL+grave 交出的視窗          |
|       "Drawer" 裡的           |     +-----------------------------------------+
|       "tandem" 區塊           |     +-----------------------------------------+
+-------------------------------+     | 3. 第二座位（巢狀 sway）                |
                                      |    一個主機視窗，class 為 "wlroots"，   |
+-------------------------------+     |    輸出 WL-1，1280x800                  |
| 4. Quickshell 外掛 au.tandem  |     |    座位 "tandem"：自己的虛擬指標與鍵盤  |
|    狀態列膠囊、字幕、         |     |    座位 "owner"：你的實體裝置           |
|    核准卡                     |     |    AT-SPI：tandem ax tree/find/press/...|
|    （核准／拒絕組合鍵）       |     +-----------------------------------------+
+-------------------------------+
```

1. **前門。** 按住 `F8` 說話，放開。`tandem listen` 錄下麥克風，由本機的 `voxtype`
   做語音轉寫，字幕會顯示它聽到什麼。認得的系統或視窗指令會立刻執行，完全不呼叫
   模型；其他的話連同一張情境卡交給你的抽屜代理。`tandem say --text` 對打字輸入做
   同樣的事。
2. **主機視窗。** 代理透過 `tandem windows`、`wait`、`open`、`arrange`、`look`、
   `key`、`close` 和 `return` 處理你 Hyprland 桌面上的視窗。只有 Tandem 開的視窗，
   或你用交出組合鍵交給它的視窗，才算數。
3. **第二座位。** `tandem seat up` 會在一個主機視窗裡啟動巢狀的 sway。它有自己的
   座位，名叫 `tandem`，配一組虛擬指標和虛擬鍵盤。你的實體滑鼠和鍵盤留在名叫
   `owner` 的座位上，所以代理在裡面做什麼都不會動到你的游標，也不會搶走你的焦點。
   用 `tandem seat open --a11y` 開的程式，先走無障礙樹（`tandem ax`），不得已才看
   像素。
4. **Quickshell 外掛 `au.tandem`。** 狀態列上的膠囊告訴你 Tandem 正在做什麼；字幕
   顯示聽到的內容和代理的回報；核准卡則把等你點頭的動作，連同完整內容一字不漏地
   攤開。這兩層浮動介面都套了 Hyprland 的 `no_screen_share` 規則。

### 第二座位怎麼跟你隔開

以 [`config/defaults/seat.json`](config/defaults/seat.json) 的實測結果為準：

- 巢狀 sway 依序宣告 `owner`、`tandem` 兩個座位。它看到的兩個主機裝置
  （`0:0:wayland-pointer-Hyprland` 和 `0:0:wayland-keyboard-Hyprland`）屬於
  `owner`；代理的虛擬指標和鍵盤屬於 `tandem`（`owner_input: "separate"`）。
- `helpers/seat_input.py` 只連線到巢狀座位登記的那個 display。遇到
  `WAYLAND_DISPLAY` 指向的主機 display，或任何其他 display，它在開 socket 之前就
  以結束碼 2 退出。
- 座位視窗需要 Hyprland 的 `render_unfocused` 規則（`needs_render_unfocused: true`），
  `tandem seat up` 會自動加上。
- 座位實測留下一個但書：座位啟動之後才出現的輸入裝置不會掛到任何座位上，會落到
  後備座位 `tandem`。實際歸屬以當下 sway `get_seats` 顯示的為準。

在主機這一側，Tandem 從不注入輸入：Hyprland 合成器上沒有虛擬指標或虛擬鍵盤，也不用
`ydotool`、`dotool` 或 `/dev/uinput`。主機上唯一的按鍵，是 Hyprland 自己的
`send_shortcut` 和 `send_key_state`，對準單一個自有或已交出的視窗，而且只限按鍵
實測證明過的工具套件。

## 安裝與移除

需要 Bun、搭配 Omarchy Quickshell 殼層的 Hyprland、Rex、sway、`grim`、`pw-record`，
以及裝好語音實測選定模型的 `voxtype`。

```sh
bun install --frozen-lockfile
bun run check
bin/tandem install --drawer-seed '["<你的抽屜啟動程式>"]' --dotfiles-status '["<你的 dotfiles 狀態指令>"]'
bin/tandem doctor --json
```

兩個選項都吃 JSON 字串陣列（也就是 argv，不是 shell 字串），會寫進新建的
`config.toml`；如果已經有這個檔，安裝程式不會動它，只會提醒缺了哪些建議的設定鍵。
`--drawer-seed` 是 Rex 工作階段 `Drawer` 還不存在時，用來啟動你抽屜代理的指令：
Tandem 自己從不建立這個工作階段。`--dotfiles-status` 是安裝和移除後會跑一次的指令，
讓你知道 dotfiles 工具有沒有察覺變動；結束碼 2 代表有檔案要你自己決定，Tandem 不會
替你處理。

`tandem install` 分十步，每個碰過的路徑都記在安裝清單裡：

1. 在 `~/.local/bin/tandem` 放一個啟動程式；
2. 在 Tandem 的狀態目錄下產生組合鍵表；
3. 把殼層外掛 `au.tandem` 連結進 Omarchy 的外掛目錄，並在 `shell.json` 裡啟用；
4. Hyprland 模組：一個載入檔，加上 `hypr/host.lua` 裡一行受管的設定，接著重新載入
   並檢查設定錯誤；
5. 代理技能放到 `~/.agents/skills/tandem/SKILL.md`；
6. 在設定目錄的 `omarchy/hooks/post-update.d/tandem-contracts` 放一個更新後掛勾，
   每次 Omarchy 更新後跑 `tandem doctor --contracts`，只有在約定被打破時才出聲；
7. 記下目前的約定；
8. 沒有 `config.toml` 時建立一份；
9. 有設定的話，跑 dotfiles 狀態指令；
10. 之前存過決策器通道的話，重新裝回去。

第 1 到第 8 步任何一步失敗，所有路徑都會還原成這次安裝前的樣子。
`hypr/bindings.lua` 從不修改，安裝只記錄它的雜湊值。

```sh
tandem uninstall           # 移除安裝加上的東西，保留設定、日誌與稽核日誌
tandem uninstall --purge   # 連 config.toml 和整個狀態目錄一起刪掉
```

移除時會重新載入 Hyprland，並拿 `host.lua` 跟安裝前存下的副本比對。如果這段時間
有別人改過，它會說 `INCONCLUSIVE`，不會亂猜。

## 組合鍵

由組合鍵實測從各自的候選清單裡挑第一個沒被占用的
（[`config/defaults/binds.json`](config/defaults/binds.json)）。只有你會用到；核准、
拒絕、恢復背後都沒有任何指令或 MCP 工具。

| 動作 | 組合鍵 | 方式 |
| --- | --- | --- |
| 說話 | `F8` | 按住 |
| 急停 | `SUPER + CTRL + Escape` | 按一下 |
| 恢復 | `SUPER + CTRL + ALT + Escape` | 按一下 |
| 核准 | `SUPER + CTRL + Y` | 按一下 |
| 拒絕 | `SUPER + CTRL + ALT + BackSpace` | 按一下 |
| 把目前的視窗交給代理 | `SUPER + CTRL + grave` | 按一下 |
| 收回來 | `SUPER + CTRL + SHIFT + grave` | 按一下 |

## 五分鐘導覽

下面每一步都是真的子指令。把 `<id>` 換成上一步拿到的穩定 ID。

```sh
# 1. 都接好了嗎？
tandem doctor
tandem status

# 2. 在 9 號工作區開一個歸代理所有、不搶焦點的視窗。
#    不加 --workspace 的話會開在 drawer.workspace，也就是你的抽屜。
tandem open --workspace 9 --float --size 640x400 -- foot
tandem windows --owned

# 3. 看它一眼。PNG 進截圖區，這次嘗試進稽核日誌。
tandem look <id>
tandem audit verify
tandem audit tail -n 1

# 4. 在裡面打字（foot 是按鍵實測證明過的工具套件之一）。
#    按鍵會等你停手 key.quiet_s 秒才送，所以你自己按完 Enter 要先等一下，
#    不然會以結束碼 8 退出。
sleep 3; tandem key <id> --text "echo hello"
sleep 3; tandem key <id> Return

# 5. 看一句話會怎麼分流，但不真的執行。
tandem say --text "把音量調小一點" --dry-run --json
tandem say --text "幫我整理一下這個 pull request" --dry-run --json

# 6. 第二座位：不碰你的游標也能做圖形介面的事。
tandem seat up
tandem seat open --a11y -- <一個 GTK 或 Qt 程式>
tandem seat windows
tandem ax tree --pid <pid>
tandem seat look
tandem seat down

# 7. 發生了什麼事，附單調時鐘的時間點。
tandem replay --last 10

# 8. 關掉 Tandem 開的視窗（自有視窗，不需要核准）。
tandem close <id>
```

接著試試組合鍵。把焦點放在你自己的某個視窗，按 `SUPER + CTRL + grave`；
`tandem windows --handed` 就會列出它，`SUPER + CTRL + SHIFT + grave` 再把它收回。
按住 `F8` 說「現在幾點」或 "what time is it"：字幕會顯示轉寫結果，即時指令隨即執行。
按 `SUPER + CTRL + Escape`，`tandem status` 會回報已急停；只有
`SUPER + CTRL + ALT + Escape` 能解除。

## 指令一覽

`tandem help` 會列出全部；每個指令都接受 `--json`，在 stdout 印出一個 JSON 物件，
診斷訊息走 stderr。

| 指令 | 用途 |
| --- | --- |
| `arrange` | 移動、浮動、調整大小或擺放 Tandem 開的視窗 |
| `audit` | 驗證或查看以雜湊串鏈的截圖稽核日誌 |
| `ax` | 讀取並操作第二座位裡程式的無障礙樹 |
| `caption` | 把一段純文字字幕存進共用的狀態檔 |
| `close` | 關閉 Tandem 開的視窗；已交出的視窗要經你核准 |
| `config` | 顯示解析後的 Tandem 設定 |
| `doctor` | 唯讀檢查 Tandem 依賴的每個元件 |
| `install` | 把 Tandem 裝進這個桌面：啟動程式、Hyprland 模組、殼層外掛、技能與更新檢查 |
| `key` | 對自有或已交出的視窗送一個組合鍵或一段文字 |
| `listen` | 按鍵說話：錄音、轉寫，然後執行這句話 |
| `look` | 擷取一個自有或已交出的視窗，存成有稽核紀錄的 PNG |
| `mcp` | 透過 stdio 以 MCP 提供 Tandem 的工具，或印出 harness 需要的設定 |
| `open` | 在某個工作區啟動程式，不搶焦點，並擁有它的視窗 |
| `replay` | 列出日誌裡的動作與單調時鐘時間點 |
| `return` | 把已交出的視窗不搶焦點地還到你的工作區 |
| `say` | 把一句話當即時指令執行，或連同情境卡交給抽屜代理 |
| `seat` | 啟動或關閉代理的巢狀座位、查看狀態、操作裡面的視窗 |
| `skill` | 印出這個 Tandem 版本的代理指南 |
| `status` | 顯示狀態檔，合併急停閂鎖與目前持有的鎖 |
| `stop` | 設下急停閂鎖並執行所有急停效果 |
| `tunnel` | 安裝或移除通往型別化決策器的 SSH 通道 |
| `uninstall` | 移除安裝加上的東西；`--purge` 連設定與狀態一起刪除 |
| `version` | 印出 Tandem 版本 |
| `wait` | 等一個視窗事件，以 JSON 印出 |
| `windows` | 列出視窗；只有自有或已交出的視窗才顯示標題 |

## 結束碼

出自 [`src/core/exit.ts`](src/core/exit.ts)。透過 MCP 時，同樣的結果以具名錯誤回傳。

| 碼 | 名稱 | 意思 |
| --- | --- | --- |
| 0 | `OK` | 完成。 |
| 1 | `FAILURE` | 出錯了，原因寫在 stderr。 |
| 2 | `USAGE` | 參數錯誤，或設定鍵不合法。 |
| 3 | `TIMEOUT` | 等待或操作逾時。 |
| 4 | `REFUSED` | 被政策或被你擋下（`not_owned`、你按了拒絕，或核准沒人回應）。 |
| 5 | `STALE_TARGET` | 視窗或控制項在選定之後變了。 |
| 6 | `STOPPED` | 急停閂鎖已設下，或它的 epoch 變了。 |
| 7 | `UNSUPPORTED` | 這台機器不支援或無法使用，例如沒證明過的工具套件，或無法新鮮擷取的隱藏視窗。 |
| 8 | `BUSY` | 另一個工作階段持有鎖，或你正在打字（`owner_typing`）。 |
| 9 | `UNKNOWN_EFFECT` | Tandem 無法確定動作有沒有發生；絕不會自動重做。 |
| 10 | `BLOCKED` | 某項實測判定為受阻。 |
| 11 | `INCONCLUSIVE` | 只有現場 QA 守門程式會用。 |
| 12 | `GUARD_FAIL` | 只有現場 QA 守門程式會用。 |

## Tandem 不會做的事

- 移動你的游標，或在你的座位上打字。Hyprland 上沒有虛擬指標或虛擬鍵盤，不用
  `ydotool`、`dotool` 或 `/dev/uinput`，不靠換剪貼簿來貼上，也不會替代理切換焦點或
  工作區。
- 讓代理核准、拒絕、恢復或做任何決定。Tandem 沒有這類指令，也沒有這類 MCP 工具；
  它們只存在於你的組合鍵和你操作的殼層外掛裡。
- 呼叫雲端託管的模型。即時指令和交辦完全不需要模型。Tandem 唯一可能呼叫的模型，是
  你自己架設、透過 `tandem tunnel` 連到區網內某個設定好的決策器端點的型別化決策器，
  而且預設關閉。
- 讀取既不是自有、也不是你交出的視窗。`tandem look` 會拒絕，`tandem windows` 也不
  顯示它的標題。
- 修改 `hypr/bindings.lua`、`$OMARCHY_PATH` 底下的任何東西，或你的聽寫設定。
- 在明確的交辦之外讀取你的 `Drawer` 工作階段。Tandem 只在標記為 `tandem` 的區塊
  裡打字，從不建立這個工作階段，讀取窗格也只是為了替你說的那句話製作情境卡。
- 一直開著麥克風。沒有喚醒詞；只有你按住 `F8` 時麥克風才開，而且上限是
  `listen.max_seconds`（預設 60 秒）。

## 實測的能力與限制

以下每一項都照實測在參考機器（Hyprland 0.57.2、sway 1.12、Rex 1.0.1）上留下的
結果陳述。決策檔在 [`config/defaults/`](config/defaults/)，報告在
[`spikes/results/`](spikes/results/)。你的版本跟實測版本不同時，`tandem doctor`
會告訴你。

**主機按鍵**（[`key-support.json`](config/defaults/key-support.json)，判定 DEGRADED）。

| 工具套件（initial class） | 組合鍵 | 文字 | 通過次數 |
| --- | --- | --- | --- |
| GTK 4 測試視窗 `^org\.tandem\.fixture$` | 可 | 可 | 30/30 |
| Chromium 應用程式 `^chrome-.+$` | 可 | 可 | 30/30 |
| foot `^foot$` | 可 | 可 | 30/30 |
| Qt QML `^org\.qt-project\.qml$` | **不可** | **不可** | 0/30 |

不在表上的 class 一律不支援，`tandem key` 會以結束碼 7（`unsupported_toolkit`）
退出。實測也發現 `focus_swap_visible: true`：你正在用的視窗察覺得到這種定向送鍵。
所以 Tandem 只在你停手 `key.quiet_s` 秒（預設 2 秒）之後才送鍵，否則以結束碼 8
回報 `owner_typing`。實測中沒有任何按鍵誤入焦點視窗，指標也沒有移動
（`stray_key_to_focused: false`、`pointer_moved: false`）。身分實測沒觀察到
Hyprland 的按鍵事件在真人按鍵時觸發（`fires_for_real: "unobserved"`），因為那次
執行期間沒有人打字。

**座位裡的無障礙樹**（[`ax.json`](config/defaults/ax.json)，判定 DEGRADED）。

| 工具套件 | 節點數 | 觸發動作 | 設定文字 | 依範圍點擊 |
| --- | --- | --- | --- | --- |
| GTK 4 | 7 | 可 | 可 | 可 |
| Qt | 6 | 可 | 可 | 可 |
| Chromium | 187 | 可 | **不可** | **不可** |

在 Chromium 裡，`tandem ax set-text` 找不到可編輯的欄位（`text_ok: false`），
`tandem seat click --ax` 也會被拒絕，因為它只開放給 `extents_ok` 的工具套件。
Chromium 要設 `ACCESSIBILITY_ENABLED=1` 才會加入無障礙匯流排。

**截圖**（[`capture.json`](config/defaults/capture.json)，判定 PASS）。不在畫面上
的視窗一樣能擷取到最新畫面（`hidden_fresh: true`，p95 18 毫秒），不需要
`render_unfocused` 規則（`needs_render_unfocused: false`）。Tandem 自己開的視窗，
開啟後 800 毫秒內不會擷取（`settle_ms_after_open`）。套了 Hyprland `no_screen_share`
規則的視窗，擷取出來是一片空白（`no_screen_share_blocks_toplevel_capture: true`）。

**第二座位**（[`seat.json`](config/defaults/seat.json)，判定 PASS）。Wayland 後端，
輸出 `WL-1`，1280x800，`owner_input: "separate"`，`needs_render_unfocused: true`。
閒置時座位（sway 加上輸入輔助程式）用了 121104 kB 記憶體。

**語音**（[`stt.json`](config/defaults/stt.json)，判定 PASS）。後端是 `voxtype` 1.3.2，
搭配本機模型 `Qwen3-ASR-0.6B-Q8_0.gguf`（GGUF 引擎，以 `-c /dev/null` 執行，所以
不讀也不改你的 Voxtype 設定）。英文和臺灣華語樣本都通過，較慢的那次花了 1964 毫秒。
沒有貼上任何東西（`pasted: false`）。實測時 Superwhisper 不在 `PATH` 上，所以沒有
被選中，它的 History 檢查也沒有記到任何一筆（`history_row: false`）。

**決策器**（[`decider.json`](config/defaults/decider.json)）。`enabled: false`。
關閉決策器時，前門在 60 句話上的精確率 1.000、召回率 1.000，每次判斷 p50 為
30.7 毫秒、p95 為 38.7 毫秒；實測期間決策器端點連不上。細節見
[docs/BENCHMARKS.md](docs/BENCHMARKS.md)。

**交辦**（[`handoff.json`](config/defaults/handoff.json)，判定 PASS）。真實代理第一回合
的第一個回覆花了 14850 毫秒；回合進行中打的字 69 毫秒後就出現。中斷鍵是 `escape`：
它會停住輸出，代理程式本身繼續執行。

Tandem 守住什麼、守不住什麼，以及紅隊測試的結果，都寫在
[docs/SECURITY.md](docs/SECURITY.md)（英文）。

## 開發

```sh
bun install --frozen-lockfile
bun run check   # tsc --noEmit、bun test、Lua 測試與輔助程式測試
```

修改這個 repo 的人要遵守的慣例，寫在 [AGENTS.md](AGENTS.md)。
