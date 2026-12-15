<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand-wordmark-dark.svg">
    <img src="docs/brand-wordmark.svg" width="236" height="48" alt="CHALKO">
  </picture>
</h1>

[English](README.md) · **Türkçe** · [Web sitesi](https://ardacankyaa.github.io/chalko/)

**Kodlama ajanları için tamamlama kapısı.**

> Kodlama ajanın işin bittiğini söylüyor. CHALKO kanıtını gösteriyor.

[20 saniyelik kısa filmi izle](https://ardacankyaa.github.io/chalko/#demo) · [Ajanına göre kurulumu seç](https://ardacankyaa.github.io/chalko/#install) · [Geri bildirim ver](https://github.com/ardacankyaa/chalko/issues/1)

Film, Stop hook akışını canlandırıyor. Ajanın yazdığı kod 20 yerine 4 döndürüyor. CHALKO başarısız testi aynı ajana geri gönderiyor. Kodu ajan düzeltiyor, testi CHALKO tekrar çalıştırıyor.

[63 saniyelik PowerShell kaydını izle](https://ardacankyaa.github.io/chalko/#real-run). Örnek Stop olaylarına CHALKO’nun verdiği üç gerçek yanıtı gösteriyoruz. Kodu elle değiştirdik ve model çağırmadık.

Kurulumdan sonra proje klasöründe `chalko preflight . --checks-only` komutuyla keşfedilen kontrolleri çalıştırmadan ve hook kurmadan görebilirsin.

Bir kodlama ajanı işi bitirip durmak istediğinde Chalko devreye girer: projenin izin verilen kontrollerini çalıştırır, sayfaları gerçek Chrome'da ölçer ve tanımlı kanıtları inceler. Bulduğu düzeltilebilir hataları, belirlenen tur ve bütçe sınırları içinde **aynı ajan oturumuna** geri gönderir. Rapor, **Verified** (doğrulandı) sonucunun hangi kanıta dayandığını ve kapsamın sınırlarını açıkça yazar.

- **Zaten kullandığın ajanın içinde çalışır.** Claude Code, Codex ve Antigravity, Chalko'yu Stop hook'u üzerinden çağırır. Yeni bir sohbet penceresi ya da sunucu yoktur.
- **Yerelde çalışır, veri toplamaz.** Her şey kendi bilgisayarında olur.
- **Önce kesin kontroller.** Standart kurulum yalnızca izin verdiğin kontrolleri çalıştırır; model ile kaynak ve görsel inceleme isteğe bağlıdır.
- **[Polish](docs/COMPLETION-GATE.md#polish).** `visualReview.polish` seçeneğini açıp bir görsel inceleyici seçtiğinde model, her ekranda kullanıcının neyi anlayabildiğini değerlendirir. Örneğin ödeme sonrası hangi ürünlerin ödendiğini kontrol eder. Zevke dayalı öneriler ek düzeltme turu başlatmaz.
- **Kanıt ve sınırlar.** Neyin geçtiği, neyin açık kaldığı ve neyin doğrulanamadığı kaydedilir.

## Neleri kontrol eder

| Alan                 | Ne olur                                                                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Proje kontrolleri    | Test ve derleme betikleri bulunur ve `--trust-checks` ile izin verdiğinde çalışır. Hata, komut ve günlük özetiyle geri gider.   |
| Görünen arayüz       | Sayfalar masaüstü ve mobil boyutta açılır; kontrast (WCAG AA), dokunma alanı, taşma, üst üste binme, odak ve alt metin ölçülür. |
| Bildirilen içerik    | Rapor toplamları veri kaynağıyla karşılaştırılır; slaytlarda kesilen metin ve 14 px altı yazı aranır.                           |
| Tarayıcı senaryoları | `*.journey.json` dosyalarındaki tıklama, yazma ve beklenen metin adımları çalıştırılır.                                         |
| Güvenlik taraması    | Gizli bilgi, ajan tedarik zinciri riski, veri sızıntısı ve bağımlılık sorunları için çevrimdışı tarama.                         |
| Veri kalitesi        | Eğitim veya rapor verisinde üretilmiş işaretler, çöp satırlar, tekrarlar ve çelişen etiketler aranır.                           |
| Kaynak ve görsel     | İsteğe bağlı: ayrı bir inceleme modeli değişen kodu ve ekran görüntülerini `DESIGN.md` veya `BRIEF.md`'ye göre değerlendirir.   |

## Kurulum

Node.js 22 veya üstü ve Git gerekir.

Playwright, çalışma zamanında kullanılan isteğe bağlı bir bağımlılıktır. CHALKO, arayüzü kontrol etmek, kullanıcı akışlarını denemek ve ekran görüntüsü almak için Chrome’u Playwright ile açar. Projenin testlerini ve derleme komutlarını Playwright olmadan da CLI üzerinden çalıştırabilirsin.

```sh
npm install -g @ardacankyaa/chalko
chalko --version
```

Aynı paketi [GitHub Releases](https://github.com/ardacankyaa/chalko/releases/tag/v1.0.2) üzerinden de indirebilirsin.

[npm paketini](https://www.npmjs.com/package/@ardacankyaa/chalko) güncellemek için aynı kurulum komutunu tekrar çalıştırabilirsin.

## Hızlı başlangıç

Ajanın üzerinde çalışacağı projenin klasöründe:

```sh
chalko preflight . --entry gate --agent claude --checks-only
chalko install-hooks . --harness claude --trust-checks --dry-run
chalko install-hooks . --harness claude --trust-checks
```

`claude`, `codex`, `antigravity` veya `all` seçebilirsin. Sonra ajanla her zamanki gibi çalış; ajan bitirmek istediğinde kapı çalışır ve ya durmasına izin verir ya da açık kalanları geri gönderir. Sonucu görmek için:

```sh
chalko status .
chalko status . --json
```

| Çıkış kodu | Sonuç        | Anlamı                                                     |
| ---------- | ------------ | ---------------------------------------------------------- |
| 0          | Verified     | Gerekli kontrollerin ve incelemelerin güncel kanıtı geçti. |
| 2          | Needs review | Kontrol, inceleme ya da insan kararı açık.                 |
| 3          | Blocked      | Önce çözülmesi gereken bir engel var.                      |
| 1          | Hata         | Geçersiz komut, klasör veya yapılandırma.                  |

## İsteğe bağlı MCP sunucusu

Genel kurulumdan sonra `chalko mcp` komutunu çalıştırabilirsin. Sunucu standart girdiden JSON-RPC istekleri bekler. İstemci bağlantıyı başlatabilir, `ping` gönderebilir ve beş inceleme aracını listeleyebilir. `--config` olmadan tüm araç çağrıları hata verir. Sunucu durum dosyası açmaz ve kilit almaz.

Araçları kullanmak için [review.config.json](examples/review.config.json) örneğini projendeki `.chalko/review.config.json` konumuna kopyala. `project.root`, `project.baseUrl`, hedef ve inceleme alanlarını düzenle. Aşağıdaki `/work/app` yerine projenin tam yolunu yaz.

[Claude Code](https://code.claude.com/docs/en/mcp) için proje klasöründe şu komutu çalıştır.

```sh
claude mcp add --transport stdio --scope local chalko -- chalko mcp --config "/work/app/.chalko/review.config.json" --state "/work/app/.chalko/review.state.json"
```

`mcpServers` kullanan diğer stdio istemcileri için şu kaydı mevcut yapılandırmaya ekle.

```json
{
  "mcpServers": {
    "chalko": {
      "command": "chalko",
      "args": [
        "mcp",
        "--config",
        "/work/app/.chalko/review.config.json",
        "--state",
        "/work/app/.chalko/review.state.json"
      ]
    }
  }
}
```

Bağlantıyı yenile ve `get_review_state` ile projeyi ve hedefi doğrula. İncelemeyi bağlı ajan yapar. Onarım işleri için açıkça `--allow-repair` izni gerekir. Betiğin tam yolunu isteyen istemciler için [Node örneğine](examples/mcp.config.json) ve [entegrasyon kılavuzuna](docs/INTEGRATION.md) bakabilirsin.

## Ölçülen sonuçlar

Aynı görev, aynı model ve aynı sınırlarla bir kez yalnız ajan (A), bir kez Chalko ile (B) çalıştırıldı; sonucu ajanın görmediği bağımsız bir denetleyici puanladı. Kimsenin söylemediği bir hata içeren beş küçük görevde ajan tek başına 0/3, Chalko ile 3/3 düzeltti. Bunlar küçük, sentetik görevlerdir: mekanizmanın çalıştığını gösterir, her hatanın yakalandığını değil. Ayrıntılar ve başarısız denemeler [İngilizce README](README.md#what-it-has-caught-in-measured-runs) ve [kanıt kaydında](docs/EVIDENCE.md).

## Belgeler

Belgeler İngilizcedir: [entegrasyon rehberi](docs/INTEGRATION.md), [tamamlama kapısı](docs/COMPLETION-GATE.md), [CLI başvurusu](docs/CHALKO.md), [güvenlik ve koruma](docs/SECURITY-AND-PROTECTION.md), [adaptör protokolü](docs/ADAPTER-PROTOCOL.md), [durum ve bilinen sınırlar](docs/STATUS.md).

Yerel kayıtlar, model girdileri ve ekran görüntüleri için [gizlilik politikasına](PRIVACY.md) bakın.

## Lisans

Telif hakkı 2026 Arda Çankaya. [Apache License 2.0](LICENSE) ile lisanslanmıştır; üçüncü taraf bildirimleri [NOTICE](NOTICE) dosyasındadır.

Chalko bağımsız bir projedir; birlikte çalıştığı ürünlerin sahibi olan Anthropic, OpenAI, Google veya başka bir şirketle bağlantılı değildir. Ürün adları sahiplerinin ticari markalarıdır ve yalnızca uyumluluğu anlatmak için kullanılır.
