use once_cell::sync::Lazy;
use regex::Regex;
use std::sync::atomic::{AtomicU8, Ordering};

static LANG_CODE: AtomicU8 = AtomicU8::new(0);

pub fn set_main_language(lang: &str) {
    let code = match lang {
        "ru" => 1,
        "be" => 2,
        _ => 0,
    };
    LANG_CODE.store(code, Ordering::Relaxed);
}

#[allow(dead_code)]
pub fn is_ru() -> bool {
    LANG_CODE.load(Ordering::Relaxed) == 1
}

fn be_static(ru: &str) -> Option<&'static str> {
    Some(match ru {
        "CurseForge недоступен в этой сборке" => "CurseForge недаступны ў гэтай зборцы",
        "Ely.by недоступен, игра запущена с вашим ником, но без скина Ely.by и входа на серверы с авторизацией Ely.by" => "Ely.by недаступны, гульня запушчана пад вашым імем, але без скіна Ely.by і ўваходу на серверы з аўтарызацыяй Ely.by",
        "Minecraft Services не вернул токен доступа." => "Minecraft Services не вярнуў токен доступу.",
        "Xbox Live недоступен в регионе этого аккаунта." => "Xbox Live недаступны ў рэгіёне гэтага ўліковага запісу.",
        "Xbox XSTS не вернул токен авторизации." => "Xbox XSTS не вярнуў токен аўтарызацыі.",
        "Автор запретил скачивание этой сборки через сторонние лаунчеры." => "Аўтар забараніў спампоўванне гэтай зборкі праз староннія лаўнчары.",
        "Аккаунт не найден" => "Уліковы запіс не знойдзены",
        "Активный аккаунт изменился во время применения скина" => "Актыўны ўліковы запіс змяніўся падчас прымянення скіна",
        "Быстрый вход пропущен: системная кодировка Windows не передаёт нелатинское имя мира в Java — выберите мир в меню игры" => "Хуткі ўваход прапушчаны: сістэмная кадзіроўка Windows не перадае нелацінскую назву свету ў Java — выберыце свет у меню гульні",
        "В архиве резервной копии отсутствует level.dat" => "У архіве рэзервовай копіі адсутнічае level.dat",
        "В архиве резервной копии повреждён файл level.dat" => "У архіве рэзервовай копіі пашкоджаны файл level.dat",
        "В лаунчере" => "У лаўнчары",
        "В эту инстанцию ещё устанавливается сборка. Дождитесь завершения." => "У гэту інстанцыю яшчэ ўсталёўваецца зборка. Дачакайцеся завяршэння.",
        "Не удалось остановить игру. Закройте её вручную и попробуйте снова." => "Не ўдалося спыніць гульню. Закрыйце яе ўручную і паўтарыце спробу.",
        "В ответе Xbox XSTS нет хеша пользователя." => "У адказе Xbox XSTS адсутнічае хэш карыстальніка.",
        "В сборке не указана версия Minecraft" => "У зборцы не пазначана версія Minecraft",
        "Введите адрес сервера" => "Увядзіце адрас сервера",
        "Войдите по логину или почте и паролю Ely.by в открывшемся окне." => "Увайдзіце па лагіне або электроннай пошце і паролі Ely.by у адкрытым акне.",
        "Войдите снова (сменилось устройство или система)" => "Увайдзіце паўторна (змянілася прылада або сістэма)",
        "Войдите через Microsoft или Ely.by, чтобы изменять скины" => "Увайдзіце праз Microsoft або Ely.by, каб змяняць скіны",
        "Войдите через Microsoft, чтобы управлять плащами" => "Увайдзіце праз Microsoft, каб кіраваць плашчамі",
        "Вход через Ely.by" => "Уваход праз Ely.by",
        "Вход через Microsoft завершился без кода авторизации." => "Уваход праз Microsoft завяршыўся без кода аўтарызацыі.",
        "Вход через Microsoft не настроен в этой сборке." => "Уваход праз Microsoft не наладжаны ў гэтай зборцы.",
        "Выберите папку лаунчера или инстанций" => "Выберыце папку лаўнчара або інстанцый",
        "Выберите файл шрифта" => "Выберыце файл шрыфта",
        "Выбранный объект не является файлом" => "Выбраны аб’ект не з’яўляецца файлам",
        "Выход" => "Выхад",
        "Доступ этого аккаунта Microsoft к Xbox Live закрыт." => "Доступ гэтага ўліковага запісу Microsoft да Xbox Live закрыты.",
        "Загрузка скина в Ely.by выполняется через сайт Ely.by (откройте ely.by/skins)" => "Загрузка скіна ў Ely.by выконваецца праз сайт Ely.by (адкрыйце ely.by/skins)",
        "Импорт отменён" => "Імпарт адменены",
        "Инстанция была удалена до завершения импорта" => "Інстанцыя была выдалена да завяршэння імпарту",
        "Инстанция не найдена" => "Інстанцыя не знойдзена",
        "Исполняемый файл Java" => "Выканальны файл Java",
        "Модпак Modrinth" => "Модпак Modrinth",
        "Можно открывать только ссылки http и https" => "Можна адкрываць толькі спасылкі http і https",
        "На этом аккаунте Microsoft нет профиля Minecraft Java." => "У гэтым уліковым запісе Microsoft адсутнічае профіль Minecraft Java.",
        "Не удалось загрузить список версий Minecraft (нет сети и сохранённой копии)" => "Не ўдалося загрузіць спіс версій Minecraft (няма сеткі і захаванай копіі)",
        "Не удалось определить версию игры" => "Не ўдалося вызначыць версію гульні",
        "Не удалось прочитать servers.dat (файл занят)" => "Не ўдалося прачытаць servers.dat (файл заняты)",
        "Не удалось распаковать файл сборки (архив повреждён?)" => "Не ўдалося распакаваць файл зборкі (магчыма, архіў пашкоджаны)",
        "Недопустимое имя мира" => "Недапушчальная назва свету",
        "Недопустимое имя файла" => "Недапушчальнае імя файла",
        "Некорректная ссылка" => "Некарэктная спасылка",
        "Некорректное имя папки мира" => "Некарэктная назва папкі свету",
        "Некорректное имя файла шрифта" => "Некарэктнае імя файла шрыфта",
        "Неподдерживаемый формат .mrpack (нужен formatVersion 1 для Minecraft)" => "Непадтрымліваемы фармат .mrpack (патрабуецца formatVersion 1 для Minecraft)",
        "Неподдерживаемый формат шрифта. Используйте .ttf, .otf, .woff или .woff2" => "Непадтрымліваемы фармат шрыфта. Выкарыстоўвайце .ttf, .otf, .woff або .woff2",
        "Нет доступного обновления" => "Няма даступнага абнаўлення",
        "Окно входа Ely.by было закрыто." => "Акно ўваходу Ely.by было закрыта.",
        "Окно входа Microsoft было закрыто." => "Акно ўваходу Microsoft было закрыта.",
        "Остановите запущенную инстанцию Minecraft перед изменением миров." => "Спыніце запушчаную інстанцыю Minecraft перад змяненнем светаў.",
        "Открыть lynapp" => "Адкрыць lynapp",
        "Офлайн-имя должно содержать от 3 до 16 символов: латинские буквы, цифры и подчёркивание." => "Аўтаномнае імя павінна змяшчаць ад 3 да 16 сімвалаў: лацінскія літары, лічбы і знак падкрэслівання.",
        "Папка мира не найдена" => "Папка свету не знойдзена",
        "Перед запуском Minecraft войдите через Ely.by ещё раз." => "Перад запускам Minecraft увайдзіце праз Ely.by яшчэ раз.",
        "Перед запуском Minecraft войдите через Microsoft или выберите офлайн-профиль." => "Перад запускам Minecraft увайдзіце праз Microsoft або выберыце аўтаномны профіль.",
        "Перед установкой модов выберите Fabric, Forge, Quilt или NeoForge." => "Перад усталяваннем модаў выберыце Fabric, Forge, Quilt або NeoForge.",
        "Для шейдеров и модпаков нужен Fabric, Forge, Quilt или NeoForge. Ванильная версия поддерживает только ресурспаки и датапаки." => "Для шэйдараў і модпакаў патрабуецца Fabric, Forge, Quilt або NeoForge. Стандартная версія падтрымлівае толькі рэсурспакі і датапакі.",
        "Перетащите файл сборки (.mrpack или .zip CurseForge), чтобы импортировать его" => "Перацягніце файл зборкі (.mrpack або .zip CurseForge), каб імпартаваць яго",
        "Проверка состояния входа через Microsoft не пройдена." => "Праверка стану ўваходу праз Microsoft не пройдзена.",
        "Размер файла шрифта должен быть не больше 20 МБ" => "Памер файла шрыфта не павінен перавышаць 20 МБ",
        "Сеанс импорта истёк, начните импорт заново" => "Сеанс імпарту скончыўся, пачніце імпарт нанова",
        "Сессия Ely.by истекла. Войдите снова." => "Тэрмін дзеяння сесіі Ely.by скончыўся. Увайдзіце паўторна.",
        "Сессия Microsoft истекла. Войдите снова, чтобы менять скины." => "Тэрмін дзеяння сесіі Microsoft скончыўся. Увайдзіце паўторна, каб змяняць скіны.",
        "Сессия Microsoft истекла. Войдите снова." => "Тэрмін дзеяння сесіі Microsoft скончыўся. Увайдзіце паўторна.",
        "Скачать lynapp" => "Спампаваць lynapp",
        "Скин должен быть текстурой PNG 64×64 (или 64×32)" => "Скін павінен быць тэкстурай PNG 64×64 (або 64×32)",
        "Скин должен быть файлом PNG" => "Скін павінен быць файлам PNG",
        "Скин не найден" => "Скін не знойдзены",
        "Слишком много запросов к Mojang. Подождите несколько секунд и попробуйте снова (HTTP 429)." => "Занадта шмат запытаў да Mojang. Пачакайце некалькі секунд і паўтарыце спробу (HTTP 429).",
        "Список версий загрузчика Fabric пуст." => "Спіс версій загрузчыка Fabric пусты.",
        "У этого аккаунта Microsoft нет профиля Xbox. Откройте xbox.com и создайте профиль." => "У гэтага ўліковага запісу Microsoft няма профілю Xbox. Адкрыйце xbox.com і стварыце профіль.",
        "Файл manifest.json повреждён: это не сборка CurseForge" => "Файл manifest.json пашкоджаны: гэта не зборка CurseForge",
        "Файл modrinth.index.json отсутствует или повреждён: это не модпак .mrpack" => "Файл modrinth.index.json адсутнічае або пашкоджаны: гэта не модпак .mrpack",
        "Файл servers.dat повреждён и не может быть прочитан" => "Файл servers.dat пашкоджаны і не можа быць прачытаны",
        "Файл обновления не найден" => "Файл абнаўлення не знойдзены",
        "Файл резервной копии не найден" => "Файл рэзервовай копіі не знойдзены",
        "Файлы шрифтов" => "Файлы шрыфтоў",
        "Хранилище ключей недоступно — разблокируйте системную связку ключей или войдите снова" => "Сховішча ключоў недаступнае — разблакіруйце сістэмную звязку ключоў або ўвайдзіце паўторна",
        "Экспорт модпака" => "Экспарт модпака",
        "Это детский аккаунт. Для входа в Minecraft нужно разрешение взрослого." => "Гэта дзіцячы ўліковы запіс. Для ўваходу ў Minecraft патрабуецца дазвол дарослага.",
        "Этому аккаунту Xbox ограничен доступ к онлайн-сервисам." => "Гэтаму ўліковаму запісу Xbox абмежаваны доступ да анлайн-сэрвісаў.",
        "Этот аккаунт Microsoft заблокирован в Xbox Live." => "Гэты ўліковы запіс Microsoft заблакіраваны ў Xbox Live.",
        "Этот загрузчик lynapp не поддерживает" => "Гэты загрузчык не падтрымліваецца lynapp",
        "Этот мир сейчас открыт в Minecraft." => "Гэты свет зараз адкрыты ў Minecraft.",
        "запуск отменён" => "запуск адменены",
        "не запущена" => "не запушчана",
        "неизвестной версии" => "невядомай версіі",
        "остановлена" => "спынена",
        _ => return None,
    })
}

static RE_JAVA_NOT_FOUND: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Java (\d+) на этом компьютере не найдена$").unwrap());
static RE_JAVA_PICK: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Выберите исполняемый файл для Java (\d+)$").unwrap());
static RE_JAVA_WRONG: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Выбрана Java (.+), а здесь нужна Java (\d+)\.$").unwrap());
static RE_XSTS: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Ошибка авторизации Xbox XSTS, HTTP (.+)$").unwrap());
static RE_XBOX_LIVE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Ошибка входа в Xbox Live: (.+)$").unwrap());
static RE_MC_XBOX: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Ошибка входа Minecraft через Xbox \(HTTP (.+)\)$").unwrap());
static RE_SIGNED_IN: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Выполнен вход: (.+)$").unwrap());
static RE_OFFLINE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Офлайн-профиль: (.+)$").unwrap());
static RE_UNSAFE_FILE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Недопустимое имя файла: (.+)$").unwrap());
static RE_FILE_NOT_FOUND: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Файл не найден: (.+)$").unwrap());
static RE_TOGGLE_EXISTS: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Не удалось переключить (.+): (.+) уже существует$").unwrap());
static RE_FILE_BUSY: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Не удалось изменить (.+): закройте игру, если она запущена, и попробуйте снова \((.+)\)$").unwrap());
static RE_CF_KEY: Lazy<Regex> = Lazy::new(|| Regex::new(r"^CurseForge не принял ключ API \(HTTP (.+)\)$").unwrap());
static RE_CF_HTTP: Lazy<Regex> = Lazy::new(|| Regex::new(r"^CurseForge вернул ошибку: HTTP (.+)$").unwrap());
static RE_CF_NO_FILE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^На CurseForge нет подходящего файла для (.+) \((.+)\)$").unwrap());
static RE_CF_AUTHOR_BLOCK: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Автор (.+) запретил скачивание через сторонние лаунчеры\. Скачайте файл на сайте CurseForge(.*)\.$").unwrap());
static RE_CF_NO_PACK: Lazy<Regex> = Lazy::new(|| Regex::new(r"^На CurseForge нет файла сборки (.+)$").unwrap());
static RE_MS_EXPIRED_FOR: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Сессия Microsoft для (.+) истекла\. Войдите снова через «Добавить аккаунт»\.$").unwrap());
static RE_JAVA_START_ERR: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Не удалось запустить Java: (.+)$").unwrap());
static RE_MC_STARTED: Lazy<Regex> = Lazy::new(|| Regex::new(r"^(.+)\. Процесс Minecraft запущен(.*)\.$").unwrap());
static RE_JAVA_LYNAPP: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Java (\d+), установлена lynapp$").unwrap());
static RE_JAVA_CUSTOM: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Своя Java (\d+)$").unwrap());
static RE_JAVA_SYS: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Системная Java (\d+)$").unwrap());
static RE_JAVA_NOT_INST: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Java (\d+) не установлена$").unwrap());
static RE_JAVA_DL_REQ: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Скачана Java (\d+) \(Minecraft требует Java (\d+)\)$").unwrap());
static RE_JAVA_USE_REQ: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Используется Java (\d+) \(Minecraft требует Java (\d+)\)$").unwrap());
static RE_JAVA_DL: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Скачана Java (\d+)$").unwrap());
static RE_JAVA_USE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Используется Java (\d+)$").unwrap());
static RE_JAVA_DL_MISMATCH: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Скачана Java (\d+), но в архиве оказалась Java (\d+)\.$").unwrap());
static RE_JAVA_UNPACK: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Не удалось распаковать архив Java: (.+)$").unwrap());
static RE_JAVA_DL_MISSING: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Скачана Java (\d+), но исполняемый файл Java в архиве не найден или повреждён\.$").unwrap());
static RE_JAVA_UPD_RUNNING: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Не удалось обновить Java, пока запущен Minecraft: (.+)$").unwrap());
static RE_MC_NO_VER: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Версии Minecraft «(.+)» не существует\. Выберите версию из списка\.$").unwrap());
static RE_LOADER_UNSUP: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Загрузчик «(.+)» не поддерживает Minecraft (.+)\. Выберите совместимое сочетание\.$").unwrap());
static RE_NO_LOADER_RELEASES: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Для Minecraft (.+) пока нет выпусков (.+)\.$").unwrap());
static RE_NO_DL_URL: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Отсутствует ссылка для загрузки (.+)$").unwrap());
static RE_FILE_CSUM: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Контрольная сумма файла не совпадает: (.+)$").unwrap());
static RE_VER_NOT_MOJANG: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Версия Minecraft не найдена в списке Mojang: (.+)$").unwrap());
static RE_LOADER_NOT_FOUND: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Загрузчик (Quilt|Forge|NeoForge) для Minecraft (.+) не найден\.$").unwrap());
static RE_PROFILE_NOT_FOUND: Lazy<Regex> = Lazy::new(|| Regex::new(r"^После установки (.+) профиль версии не найден\.$").unwrap());
static RE_INSTALLER_ERR: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?s)^Установщик (.+) завершился с ошибкой:\n(.*)$").unwrap());
static RE_UNSAFE_PACK_PATH: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Недопустимый путь внутри сборки: (.+)$").unwrap());
static RE_CSUM: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Контрольная сумма не совпадает: (.+)$").unwrap());
static RE_MR_NO_FILE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^На Modrinth нет подходящего файла для (.+) \((.+)\)$").unwrap());
static RE_MR_NO_PACK: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Нет файла \.mrpack для (.+)$").unwrap());
static RE_MOJANG_SKIN: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Mojang отклонил скин \(HTTP ([^)]+)\)(.*)$").unwrap());
static RE_UPD_HTTP: Lazy<Regex> = Lazy::new(|| Regex::new(r"^Сервер обновлений вернул HTTP (.+)$").unwrap());

fn be_dynamic(ru: String) -> String {
    if let Some(s) = be_static(&ru) {
        return s.to_string();
    }
    if let Some(c) = RE_JAVA_NOT_FOUND.captures(&ru) {
        return format!("Java {} на гэтым камп’ютары не знойдзена", &c[1]);
    }
    if let Some(c) = RE_JAVA_PICK.captures(&ru) {
        return format!("Выберыце выканальны файл для Java {}", &c[1]);
    }
    if let Some(c) = RE_JAVA_WRONG.captures(&ru) {
        let got = be_static(&c[1]).unwrap_or(&c[1]);
        return format!("Выбрана Java {got}, а тут патрабуецца Java {}.", &c[2]);
    }
    if let Some(c) = RE_XSTS.captures(&ru) {
        return format!("Памылка аўтарызацыі Xbox XSTS, HTTP {}", &c[1]);
    }
    if let Some(c) = RE_XBOX_LIVE.captures(&ru) {
        return format!("Памылка ўваходу ў Xbox Live: {}", &c[1]);
    }
    if let Some(c) = RE_MC_XBOX.captures(&ru) {
        return format!("Памылка ўваходу ў Minecraft праз Xbox (HTTP {})", &c[1]);
    }
    if let Some(c) = RE_SIGNED_IN.captures(&ru) {
        return format!("Выкананы ўваход: {}", &c[1]);
    }
    if let Some(c) = RE_OFFLINE.captures(&ru) {
        return format!("Аўтаномны профіль: {}", &c[1]);
    }
    if let Some(c) = RE_UNSAFE_FILE.captures(&ru) {
        return format!("Недапушчальнае імя файла: {}", &c[1]);
    }
    if let Some(c) = RE_FILE_NOT_FOUND.captures(&ru) {
        return format!("Файл не знойдзены: {}", &c[1]);
    }
    if let Some(c) = RE_TOGGLE_EXISTS.captures(&ru) {
        return format!("Не ўдалося пераключыць {}: {} ужо існуе", &c[1], &c[2]);
    }
    if let Some(c) = RE_FILE_BUSY.captures(&ru) {
        return format!("Не ўдалося змяніць {}: закрыйце гульню, калі яна запушчана, і паўтарыце спробу ({})", &c[1], &c[2]);
    }
    if let Some(c) = RE_CF_KEY.captures(&ru) {
        return format!("CurseForge не прыняў ключ API (HTTP {})", &c[1]);
    }
    if let Some(c) = RE_CF_HTTP.captures(&ru) {
        return format!("CurseForge вярнуў памылку: HTTP {}", &c[1]);
    }
    if let Some(c) = RE_CF_NO_FILE.captures(&ru) {
        return format!("На CurseForge няма адпаведнага файла для {} ({})", &c[1], &c[2]);
    }
    if let Some(c) = RE_CF_AUTHOR_BLOCK.captures(&ru) {
        return format!("Аўтар {} забараніў спампоўванне праз староннія лаўнчары. Спампуйце файл на сайце CurseForge{}.", &c[1], &c[2]);
    }
    if let Some(c) = RE_CF_NO_PACK.captures(&ru) {
        return format!("На CurseForge няма файла зборкі {}", &c[1]);
    }
    if let Some(c) = RE_MS_EXPIRED_FOR.captures(&ru) {
        return format!("Тэрмін дзеяння сесіі Microsoft для {} скончыўся. Увайдзіце паўторна праз «Дадаць уліковы запіс».", &c[1]);
    }
    if let Some(c) = RE_JAVA_START_ERR.captures(&ru) {
        return format!("Не ўдалося запусціць Java: {}", &c[1]);
    }
    if let Some(c) = RE_MC_STARTED.captures(&ru) {
        return format!("{}. Працэс Minecraft запушчаны{}.", &c[1], &c[2]);
    }
    if let Some(c) = RE_JAVA_LYNAPP.captures(&ru) {
        return format!("Java {}, усталявана lynapp", &c[1]);
    }
    if let Some(c) = RE_JAVA_CUSTOM.captures(&ru) {
        return format!("Уласная Java {}", &c[1]);
    }
    if let Some(c) = RE_JAVA_SYS.captures(&ru) {
        return format!("Сістэмная Java {}", &c[1]);
    }
    if let Some(c) = RE_JAVA_NOT_INST.captures(&ru) {
        return format!("Java {} не ўсталявана", &c[1]);
    }
    if let Some(c) = RE_JAVA_DL_REQ.captures(&ru) {
        return format!("Спампавана Java {} (Minecraft патрабуе Java {})", &c[1], &c[2]);
    }
    if let Some(c) = RE_JAVA_USE_REQ.captures(&ru) {
        return format!("Выкарыстоўваецца Java {} (Minecraft патрабуе Java {})", &c[1], &c[2]);
    }
    if let Some(c) = RE_JAVA_DL.captures(&ru) {
        return format!("Спампавана Java {}", &c[1]);
    }
    if let Some(c) = RE_JAVA_USE.captures(&ru) {
        return format!("Выкарыстоўваецца Java {}", &c[1]);
    }
    if let Some(c) = RE_JAVA_DL_MISMATCH.captures(&ru) {
        return format!("Спампавана Java {}, але ў архіве аказалася Java {}.", &c[1], &c[2]);
    }
    if let Some(c) = RE_JAVA_UNPACK.captures(&ru) {
        return format!("Не ўдалося распакаваць архіў Java: {}", &c[1]);
    }
    if let Some(c) = RE_JAVA_DL_MISSING.captures(&ru) {
        return format!("Спампавана Java {}, але выканальны файл Java ў архіве не знойдзены або пашкоджаны.", &c[1]);
    }
    if let Some(c) = RE_JAVA_UPD_RUNNING.captures(&ru) {
        return format!("Не ўдалося абнавіць Java, пакуль запушчаны Minecraft: {}", &c[1]);
    }
    if let Some(c) = RE_MC_NO_VER.captures(&ru) {
        return format!("Версіі Minecraft «{}» не існуе. Выберыце версію са спіса.", &c[1]);
    }
    if let Some(c) = RE_LOADER_UNSUP.captures(&ru) {
        return format!("Загрузчык «{}» не падтрымлівае Minecraft {}. Выберыце сумяшчальнае спалучэнне.", &c[1], &c[2]);
    }
    if let Some(c) = RE_NO_LOADER_RELEASES.captures(&ru) {
        return format!("Для Minecraft {} пакуль няма выпускаў {}.", &c[1], &c[2]);
    }
    if let Some(c) = RE_NO_DL_URL.captures(&ru) {
        return format!("Адсутнічае спасылка для загрузкі {}", &c[1]);
    }
    if let Some(c) = RE_FILE_CSUM.captures(&ru) {
        return format!("Кантрольная сума файла не супадае: {}", &c[1]);
    }
    if let Some(c) = RE_VER_NOT_MOJANG.captures(&ru) {
        return format!("Версія Minecraft не знойдзена ў спісе Mojang: {}", &c[1]);
    }
    if let Some(c) = RE_LOADER_NOT_FOUND.captures(&ru) {
        return format!("Загрузчык {} для Minecraft {} не знойдзены.", &c[1], &c[2]);
    }
    if let Some(c) = RE_PROFILE_NOT_FOUND.captures(&ru) {
        return format!("Пасля ўсталявання {} профіль версіі не знойдзены.", &c[1]);
    }
    if let Some(c) = RE_INSTALLER_ERR.captures(&ru) {
        return format!("Усталёўшчык {} завяршыўся з памылкай:\n{}", &c[1], &c[2]);
    }
    if let Some(c) = RE_UNSAFE_PACK_PATH.captures(&ru) {
        return format!("Недапушчальны шлях унутры зборкі: {}", &c[1]);
    }
    if let Some(c) = RE_CSUM.captures(&ru) {
        return format!("Кантрольная сума не супадае: {}", &c[1]);
    }
    if let Some(c) = RE_MR_NO_FILE.captures(&ru) {
        return format!("На Modrinth няма адпаведнага файла для {} ({})", &c[1], &c[2]);
    }
    if let Some(c) = RE_MR_NO_PACK.captures(&ru) {
        return format!("Няма файла .mrpack для {}", &c[1]);
    }
    if let Some(c) = RE_MOJANG_SKIN.captures(&ru) {
        return format!("Mojang адхіліў скін (HTTP {}){}", &c[1], &c[2]);
    }
    if let Some(c) = RE_UPD_HTTP.captures(&ru) {
        return format!("Сервер абнаўленняў вярнуў HTTP {}", &c[1]);
    }
    ru
}

pub fn tr<'a>(en: &'a str, ru: &'a str) -> &'a str {
    match LANG_CODE.load(Ordering::Relaxed) {
        1 => ru,
        2 => be_static(ru).unwrap_or(ru),
        _ => en,
    }
}

pub fn tr_string(en: String, ru: String) -> String {
    match LANG_CODE.load(Ordering::Relaxed) {
        1 => ru,
        2 => be_dynamic(ru),
        _ => en,
    }
}
