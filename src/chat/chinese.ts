// Simplified -> traditional Chinese, so that the guided mode understands a customer who types 预约 or 标准服务 as well as 預約 or 標準服務.
//
// The table holds only characters that exist in Simplified Chinese alone. A character that is also in everyday use in Traditional text
// (周 后 台 里 干 表 只 ...) is never rewritten: the parser accepts both forms of the few of them that matter (周/週, 后/後).
// 发 becomes 髮 (hair) and 钟 becomes 鐘 (clock): in a booking message that is what they mean, and matchForm() treats 發 as 髮 anyway.
//
// The characters and their traditional forms come from the data of Open Chinese Convert (OpenCC, https://github.com/BYVoid/OpenCC), files
// STCharacters.txt and TWVariants.txt, licensed under the Apache License 2.0 (a copy is in licenses/OpenCC-Apache-2.0.txt).
// Changes made here: only the common characters (GB2312 level 1) that exist in Simplified Chinese alone are kept, the Taiwan standard
// forms of TWVariants.txt are used, and 发 and 钟 are set as described above.

const SIMPLIFIED = [
  "万与专业丛东丝丢两严丧个临为丽举么义乌乐乔习乡书买乱争亏亚产亩亲亿仅从仑仓仪们价众优会伞伟传伤伦伪体侠侣侥侦侧侨侩俩俭债",
  "倾偿储儿兑党兰关兴兹养兽内冈册写军农冯冲决况冻净凄准凉减凑凛几凤凭凯击凿刘则刚创删别刹刽剂剐剑剥剧劝办务动励劲劳势勋匀区",
  "医华协单卖卢卤卧卫却厂厅历厉压厌厕厘厢厦厨厩县叁参双发变叙叠叶号叹吓吕吗吨听启吴呐呕员呛呜咏咙响哑哗哟唤啮啸喷嘘嘱嚣团园",
  "囱围国图圆圣场坏块坚坛坝坞坟坠垄垒垦垫堑堕墙壮声壳壶处备复够头夹夺奋奖奥妆妇妈娄娇娱婴婶孙学孪宁宝实宠审宪宫宽宾寝对寻导",
  "寿将尔尘尝尧尽层屉届属屡屿岁岂岗岛岭岿峡峦崭巩币帅师帐帜带帧帮幂并广庄庆庐库应庙庞废开异弃张弥弯弹强归当录彦彻径忆忧怀态",
  "怂怜总恋恒恳恶恼悦悬悯惊惧惨惩惫惭惮惯愤愿慑懒戏战户执扩扫扬扰抚抛抠抡抢护报担拟拢拣拥拦拧拨择挂挚挛挝挞挟挠挡挣挤挥捞损",
  "捡换捣据掳掷掸掺揽搀搁搂搅携摄摆摇摈摊撑撵擞攒敌敛数斋斩断无旧时旷昼显晋晓晕暂术机杀杂权条来杨极构枢枣枪枫柜柠栅标栈栋栏",
  "树栖样档桥桨桩梦检椭楼槛横樱橱欢欧歼残殴毁毕毙毡气氢汇汉汤汹沟没沤沥沦沧沪泞泪泻泼泽洁洒洼浅浆浇浊测济浑浓涂涛涝涟涡涣涤",
  "润涧涨涩淀渊渍渐渔渗温湾湿溃溅滚滞满滤滥滦滨滩潍潜澜濒灭灯灵灾灿炉点炼炽烁烂烃烛烟烦烧烩烫烬热焕熏爱爷牵牺犊状犹狈狞独狭",
  "狮狰狱猎猪猫献獭玛环现珐琐琼瑶瓮电画畅畴疗疟疡疮疯痈痉痒痪瘪瘫癣皑皱盏盐监盖盗盘睁瞒瞩矫矾矿码砖砚砾础硕确碍碱礼祷祸禄离",
  "秃秆种积称秽税稳穷窃窍窑窜窝窥竖竞笋笔笺笼筛筹签简箩篓篮篱类粤粪粮紧纠红纤约级纪纫纬纯纱纲纳纵纶纷纸纹纺纽线练组绅细织终",
  "绊绍绎经绑绒结绕绘给绚络绝绞统绢绣绥绦继绩绪续绰绳维绵绷绸综绽绿缀缄缅缆缉缎缓缔缕编缘缚缝缠缨缩缮缴网罗罚罢羡翘耸耻聂聋",
  "职联聪肃肠肤肮肾肿胀胁胆胜胶脉脏脐脑脓脚脱脸腊腻腾舆舰舱艰艳艺节芜芦苇苍苏苹茎茧荆荚荡荣荤荧荫药莱莲获莹萝萤营萧萨葱蒋蓝",
  "蓟蔷蔼蕴虏虑虚虽虾蚀蚁蚂蚕蛊蛮蛰蜕蜗蜡蝇蝉蝎衅衔补衬袄袜袭装裤见观规觅视览觉触誉誊计订讣认讥讨让讫训议讯记讲讳讶许讹论讼",
  "讽设访诀证评诅识诈诉诊诌词译试诗诚诛话诞诡询诣该详诧诫诬语误诱诲说诵请诸诺读诽课谁调谅谆谈谊谋谍谎谐谓谗谚谜谢谣谤谦谨谩",
  "谬谭谰谱谴贝贞负贡财责贤败账货质贩贪贫贬购贮贯贰贱贴贵贷贸费贺贼贾贿赁赂赃资赊赋赌赎赏赐赔赖赘赚赛赞赠赡赢赣赵赶趋跃践踌",
  "踪蹿躯车轧轨轩转轮软轰轴轻载轿较辅辆辈辉辊辐辑输辕辖辗辙辞辩辫边辽达迁过迈运还这进远违连迟迹适选逊递逻遗遥邓邮邹邻郑郧郸",
  "酝酱酿释鉴针钉钎钒钓钙钝钞钟钠钡钢钥钦钧钨钩钮钱钳钵钻钾铀铁铂铃铅铆铜铝铡铣铬铭铰铱铲银铸铺链销锁锄锅锈锋锌锐锑锗错锚锡",
  "锣锤锥锦锨锭键锯锰锹锻镀镁镇镊镍镐镑镜镣镭镰镶长门闪闭问闯闰闲间闷闸闹闺闻闽阀阁阂阅阉阎阐阑阔队阳阴阵阶际陆陇陈陕陨险随",
  "隐隶难雏雾静韦韧韩韵页顶顷项顺须顽顾顿颁颂预颅领颇颈颊颐频颓颖颗题颜额颠颤颧风飘飞饥饭饮饯饰饱饲饵饶饺饼饿馁馅馆馈馋馏馒",
  "马驭驮驯驰驱驳驴驶驹驻驼驾骂骄骆骇骋验骏骑骗骚骡骤鱼鲁鲍鲜鲤鲸鳃鳖鳞鸟鸡鸣鸥鸦鸭鸯鸳鸵鸽鸿鹃鹅鹊鹏鹤鹰麦黄齐齿龄龋龙龚龟",
].join("");

// The same characters, in the same order, in their traditional forms.
const TRADITIONAL = [
  "萬與專業叢東絲丟兩嚴喪個臨為麗舉麼義烏樂喬習鄉書買亂爭虧亞產畝親億僅從侖倉儀們價眾優會傘偉傳傷倫偽體俠侶僥偵側僑儈倆儉債",
  "傾償儲兒兌黨蘭關興茲養獸內岡冊寫軍農馮衝決況凍淨悽準涼減湊凜幾鳳憑凱擊鑿劉則剛創刪別剎劊劑剮劍剝劇勸辦務動勵勁勞勢勳勻區",
  "醫華協單賣盧滷臥衛卻廠廳歷厲壓厭廁釐廂廈廚廄縣叄參雙髮變敘疊葉號嘆嚇呂嗎噸聽啟吳吶嘔員嗆嗚詠嚨響啞譁喲喚齧嘯噴噓囑囂團園",
  "囪圍國圖圓聖場壞塊堅壇壩塢墳墜壟壘墾墊塹墮牆壯聲殼壺處備復夠頭夾奪奮獎奧妝婦媽婁嬌娛嬰嬸孫學孿寧寶實寵審憲宮寬賓寢對尋導",
  "壽將爾塵嘗堯盡層屜屆屬屢嶼歲豈崗島嶺巋峽巒嶄鞏幣帥師帳幟帶幀幫冪並廣莊慶廬庫應廟龐廢開異棄張彌彎彈強歸當錄彥徹徑憶憂懷態",
  "慫憐總戀恆懇惡惱悅懸憫驚懼慘懲憊慚憚慣憤願懾懶戲戰戶執擴掃揚擾撫拋摳掄搶護報擔擬攏揀擁攔擰撥擇掛摯攣撾撻挾撓擋掙擠揮撈損",
  "撿換搗據擄擲撣摻攬攙擱摟攪攜攝擺搖擯攤撐攆擻攢敵斂數齋斬斷無舊時曠晝顯晉曉暈暫術機殺雜權條來楊極構樞棗槍楓櫃檸柵標棧棟欄",
  "樹棲樣檔橋槳樁夢檢橢樓檻橫櫻櫥歡歐殲殘毆毀畢斃氈氣氫匯漢湯洶溝沒漚瀝淪滄滬濘淚瀉潑澤潔灑窪淺漿澆濁測濟渾濃塗濤澇漣渦渙滌",
  "潤澗漲澀澱淵漬漸漁滲溫灣溼潰濺滾滯滿濾濫灤濱灘濰潛瀾瀕滅燈靈災燦爐點煉熾爍爛烴燭煙煩燒燴燙燼熱煥燻愛爺牽犧犢狀猶狽獰獨狹",
  "獅猙獄獵豬貓獻獺瑪環現琺瑣瓊瑤甕電畫暢疇療瘧瘍瘡瘋癰痙癢瘓癟癱癬皚皺盞鹽監蓋盜盤睜瞞矚矯礬礦碼磚硯礫礎碩確礙鹼禮禱禍祿離",
  "禿稈種積稱穢稅穩窮竊竅窯竄窩窺豎競筍筆箋籠篩籌籤簡籮簍籃籬類粵糞糧緊糾紅纖約級紀紉緯純紗綱納縱綸紛紙紋紡紐線練組紳細織終",
  "絆紹繹經綁絨結繞繪給絢絡絕絞統絹繡綏絛繼績緒續綽繩維綿繃綢綜綻綠綴緘緬纜緝緞緩締縷編緣縛縫纏纓縮繕繳網羅罰罷羨翹聳恥聶聾",
  "職聯聰肅腸膚骯腎腫脹脅膽勝膠脈髒臍腦膿腳脫臉臘膩騰輿艦艙艱豔藝節蕪蘆葦蒼蘇蘋莖繭荊莢蕩榮葷熒蔭藥萊蓮獲瑩蘿螢營蕭薩蔥蔣藍",
  "薊薔藹蘊虜慮虛雖蝦蝕蟻螞蠶蠱蠻蟄蛻蝸蠟蠅蟬蠍釁銜補襯襖襪襲裝褲見觀規覓視覽覺觸譽謄計訂訃認譏討讓訖訓議訊記講諱訝許訛論訟",
  "諷設訪訣證評詛識詐訴診謅詞譯試詩誠誅話誕詭詢詣該詳詫誡誣語誤誘誨說誦請諸諾讀誹課誰調諒諄談誼謀諜謊諧謂讒諺謎謝謠謗謙謹謾",
  "謬譚讕譜譴貝貞負貢財責賢敗賬貨質販貪貧貶購貯貫貳賤貼貴貸貿費賀賊賈賄賃賂贓資賒賦賭贖賞賜賠賴贅賺賽贊贈贍贏贛趙趕趨躍踐躊",
  "蹤躥軀車軋軌軒轉輪軟轟軸輕載轎較輔輛輩輝輥輻輯輸轅轄輾轍辭辯辮邊遼達遷過邁運還這進遠違連遲跡適選遜遞邏遺遙鄧郵鄒鄰鄭鄖鄲",
  "醞醬釀釋鑑針釘釺釩釣鈣鈍鈔鐘鈉鋇鋼鑰欽鈞鎢鉤鈕錢鉗缽鑽鉀鈾鐵鉑鈴鉛鉚銅鋁鍘銑鉻銘鉸銥鏟銀鑄鋪鏈銷鎖鋤鍋鏽鋒鋅銳銻鍺錯錨錫",
  "鑼錘錐錦鍁錠鍵鋸錳鍬鍛鍍鎂鎮鑷鎳鎬鎊鏡鐐鐳鐮鑲長門閃閉問闖閏閒間悶閘鬧閨聞閩閥閣閡閱閹閻闡闌闊隊陽陰陣階際陸隴陳陝隕險隨",
  "隱隸難雛霧靜韋韌韓韻頁頂頃項順須頑顧頓頒頌預顱領頗頸頰頤頻頹穎顆題顏額顛顫顴風飄飛飢飯飲餞飾飽飼餌饒餃餅餓餒餡館饋饞餾饅",
  "馬馭馱馴馳驅駁驢駛駒駐駝駕罵驕駱駭騁驗駿騎騙騷騾驟魚魯鮑鮮鯉鯨鰓鱉鱗鳥雞鳴鷗鴉鴨鴦鴛鴕鴿鴻鵑鵝鵲鵬鶴鷹麥黃齊齒齡齲龍龔龜",
].join("");

const TARGETS = [...TRADITIONAL];
const TABLE: ReadonlyMap<string, string> = new Map([...SIMPLIFIED].map((character, index): [string, string] => [character, TARGETS[index]!]));

/** `text` with its simplified characters written in their traditional forms; everything else stays as it is. */
export const toTraditional = (text: string): string => text.replace(/[\u3400-\u9fff]/g, (character) => TABLE.get(character) ?? character);

/** The form in which Chinese words are compared: one script, and 發 counts as 髮 (people often write 剪發; the standard spelling is 剪髮). */
export const matchForm = (text: string): string => toTraditional(text).replace(/發/g, "髮");

/** The table itself, for the test that guards it against a slipped character. */
export const characterTable = { simplified: SIMPLIFIED, traditional: TRADITIONAL } as const;
