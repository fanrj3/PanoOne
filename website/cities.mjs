// Text arrays follow the zh-CN, en, es, hi, ar indices in languages.mjs.
// Coordinates and times come from the photo records. Map coordinates refer to the
// 940 × 1410 local SVG grid, including the rotation indicated by each north arrow.
// Commons IDs resolve to the licensed source records for the additional sequences.
export const cities = [
  {
    key: 'saitama', name: ['埼玉','Saitama','Saitama','साइतामा','سايتاما'], location: ['日本 · 埼玉市','Saitama, Japan','Saitama, Japón','साइतामा, जापान','سايتاما، اليابان'],
    road: ['国道17号','Route 17','Ruta 17','राष्ट्रीय मार्ग 17','الطريق 17'], zone: 'Asia/Tokyo', first: 0,
    author: 'rsnaru', width: 2048, height: 1536,
    angle: 0, scale: 200, bar: 21.2766,
    points: [[655.7,1221.7],[533.7,871],[458.4,651.5],[385.5,459.9],[293,194]],
    path: '655.7,1221.7 533.7,871 458.4,651.5 385.5,459.9 293,194',
    samples: [
      {
        id: '1325689235505015', file: 'saitama.jpg',
        lat: 35.887628488751, lon: 139.63017909245, taken: '2023-12-28T10:34:03+09:00',
        alt: ['浅绿色的人行天桥横跨国道，街边的银杏还有些黄叶。', 'A pale green footbridge spans the road beside a ginkgo with yellow leaves.','Una pasarela verde y un ginkgo de hojas amarillas.','पीले पत्तों वाले गिंको पेड़ के पास हल्का हरा पैदल पुल।','جسر مشاة أخضر فاتح بجوار شجرة جنكة صفراء الأوراق.']
      },
      {
        id: '1078967987171360', file: '1078967987171360.jpg',
        lat: 35.890778452851, lon: 139.62882680799, taken: '2023-12-28T10:34:33+09:00',
        alt: ['前方是北与野站附近的铁路高架。', 'The railway viaduct beside Kita-Yono Station.','El viaducto junto a la estación de Kita-Yono.','किता-योनो स्टेशन के पास रेलवे पुल।','جسر السكة الحديدية قرب محطة كيتا يونو.']
      },
      {
        id: '843276654685249', file: '843276654685249.jpg',
        lat: 35.892750512657, lon: 139.62799088649, taken: '2023-12-28T10:36:06+09:00',
        alt: ['国道十字路口的人行横道与沿街店铺。', 'A pedestrian crossing at an intersection lined with shops.','Un paso de peatones en un cruce con comercios.','दुकानों वाले चौराहे पर ज़ेब्रा क्रॉसिंग।','ممر مشاة عند تقاطع تحيط به متاجر.']
      },
      {
        id: '3987666204826661', file: '3987666204826661.jpg',
        lat: 35.894471581373, lon: 139.62718261314, taken: '2023-12-28T10:36:30+09:00',
        alt: ['人行天桥的楼梯从左侧街角向上延伸。', 'A staircase leads up to the footbridge on the left.','Escaleras a la izquierda que suben a la pasarela.','बाईं ओर पैदल पुल तक जाती सीढ़ियाँ।','درج يصعد إلى جسر المشاة على اليسار.']
      },
      {
        id: '2007031516400469', file: '2007031516400469.jpg',
        lat: 35.896859855357, lon: 139.62615770206, taken: '2023-12-28T10:37:00+09:00',
        alt: ['路口前方的高层住宅楼。', 'A tall apartment building beyond the intersection.','Una torre residencial al otro lado del cruce.','चौराहे के उस पार एक ऊँची आवासीय इमारत।','برج سكني على الجانب الآخر من التقاطع.']
      }
    ]
  },
  {
    key: 'syd', name: ['悉尼','Sydney','Sídney','सिडनी','سيدني'], location: ['澳大利亚 · 悉尼','Sydney, Australia','Sídney, Australia','सिडनी, ऑस्ट्रेलिया','سيدني، أستراليا'],
    road: ['悉尼海港大桥','Harbour Bridge','Puente de la bahía','हार्बर ब्रिज','جسر الميناء'], zone: 'Australia/Sydney', first: 3,
    author: 'jlstudio', width: 1280, height: 960,
    angle: -13, scale: 200, bar: 21.429,
    points: [[333.1,1228.1],[412,938.3],[478.2,682.9],[540,431.8],[606.9,181.9]],
    path: '333.1,1228.1 338.2,1213.5 342.5,1198.3 347.4,1183.8 350.8,1169.6 355.4,1156.9 359.7,1142.6 363.3,1127.7 367.7,1113.3 371.7,1098.3 375.4,1083.0 379.4,1067.0 383.3,1051.4 386.7,1035.5 390.8,1019.1 394.4,1002.6 398.3,986.8 402.4,970.1 407.8,953.9 412.0,938.3 417.1,921.6 421.6,905.6 426.1,889.2 430.2,872.8 434.7,856.6 438.0,841.1 442.2,825.4 446.4,809.7 449.4,795.3 453.5,780.9 457.1,766.7 460.7,752.0 463.6,739.5 467.3,724.7 470.3,712.0 474.4,697.4 478.2,682.9 481.6,669.3 484.4,656.1 488.2,642.0 492.2,627.8 496.4,613.9 498.0,598.6 500.2,588.5 501.4,584.0 503.6,572.8 504.8,561.1 514.1,526.9 517.2,514.9 520.2,500.8 523.2,487.5 527.1,474.5 531.0,460.8 535.2,445.3 540.0,431.8 544.1,415.6 548.9,399.4 554.1,383.4 558.2,367.9 560.5,354.3 563.1,341.2 567.2,328.9 572.1,316.4 575.4,303.8 578.9,290.7 581.8,278.2 585.0,264.8 589.6,251.2 593.3,237.2 596.2,222.9 599.3,208.6 603.0,195.5 606.9,181.9',
    samples: [
      {
        id: '1515078656393002', commons: 182545080, taken: '2025-11-03T20:22:35Z',
        lat: -33.85953266, lon: 151.20601298,
        alt: ['海港大桥南侧的引桥和车道指示牌。','Lane signs on the southern approach to the Harbour Bridge.','Señales de carril en el acceso sur al puente.','पुल के दक्षिणी रास्ते पर लेन के संकेत।','لافتات المسارات على المدخل الجنوبي للجسر.']
      },
      {
        id: '1500265317871338', commons: 182545119, taken: '2025-11-03T20:22:54Z',
        lat: -33.85717269, lon: 151.20753866,
        alt: ['从引桥望向海港大桥的桥塔和钢拱。','Approaching the stone pylons and steel arch of the Harbour Bridge.','Los pilares y el arco de acero vistos desde el acceso al puente.','पुल की ओर जाते हुए पत्थर के खंभे और इस्पात की मेहराब।','دعامات حجرية وقوس فولاذي عند مدخل الجسر.']
      },
      {
        id: '826845210142175', commons: 182545158, taken: '2025-11-03T20:23:11Z',
        lat: -33.85508606, lon: 151.2088485,
        alt: ['车辆驶入两座石砌桥塔之间。','Traffic passing between two stone bridge pylons.','Vehículos entre dos pilares de piedra.','पत्थर के दो खंभों के बीच से गुज़रती गाड़ियाँ।','سيارات تمر بين دعامتين حجريتين.']
      },
      {
        id: '1384446813211308', commons: 182545195, taken: '2025-11-03T20:23:30Z',
        lat: -33.85302767, lon: 151.21010268,
        alt: ['海港大桥的钢架和两侧的海湾。','The steel truss of the Harbour Bridge above the water.','La estructura de acero del puente sobre la bahía.','खाड़ी के ऊपर पुल का इस्पाती ढाँचा।','الهيكل الفولاذي للجسر فوق الخليج.']
      },
      {
        id: '1372939211060802', commons: 182545231, taken: '2025-11-03T20:23:48Z',
        lat: -33.85099032, lon: 151.21140665,
        alt: ['钢桥梁下的车流和右边的巴士。','A bus and other traffic beneath the steel beams.','Un autobús y otros vehículos bajo las vigas de acero.','इस्पात की बीमों के नीचे बस और अन्य गाड़ियाँ।','حافلة وسيارات تحت العوارض الفولاذية.']
      }
    ]
  },
  {
    key: 'nyc', name: ['纽约','New York','Nueva York','न्यूयॉर्क','نيويورك'], location: ['美国 · 纽约','New York, USA','Nueva York, EE. UU.','न्यूयॉर्क, अमेरिका','نيويورك، الولايات المتحدة'],
    road: ['曼哈顿中城','Midtown Manhattan','Midtown Manhattan','मिडटाउन मैनहैटन','وسط مانهاتن'], zone: 'America/New_York', first: 3,
    author: 'smartmaper', width: 1280, height: 960,
    angle: -28, scale: 100, bar: 23.328,
    points: [[589.8,182.2],[473.2,321.6],[470.7,564.3],[462,1040.3],[350.2,1227.8]],
    path: '589.8,182.2 463.3,211.3 462.6,225.3 461.3,237.8 472.4,274.5 473.2,321.6 473.4,350.8 472.2,475.0 471.1,534.0 470.8,546.8 470.7,564.3 471.1,576.0 471.3,587.8 464.8,842.5 464.7,867.8 462.0,1040.3 461.5,1065.4 460.9,1088.7 457.9,1150.0 449.6,1184.9 350.2,1227.8',
    samples: [
      {
        id: '1920397454779406', commons: 200383418, taken: '2019-12-15T14:56:18Z',
        lat: 40.755283, lon: -73.967541,
        alt: ['红砖楼之间的路口，远处是玻璃幕墙高楼。','A glass tower beyond red brick buildings at an intersection.','Una torre acristalada al fondo de un cruce entre edificios de ladrillo.','लाल ईंटों की इमारतों के पीछे काँच की एक ऊँची इमारत।','برج زجاجي خلف مبانٍ من الطوب الأحمر عند التقاطع.']
      },
      {
        id: '2852950921585050', commons: 200383508, taken: '2019-12-15T14:57:19Z',
        lat: 40.755003, lon: -73.968452,
        alt: ['曼哈顿中城的十字路口和斑马线。','A crosswalk at a Midtown Manhattan intersection.','Un paso de peatones en Midtown Manhattan.','मिडटाउन मैनहैटन के चौराहे पर पैदल पारपथ।','ممر مشاة عند تقاطع في وسط مانهاتن.']
      },
      {
        id: '765761310971066', commons: 200383559, taken: '2019-12-15T14:57:36Z',
        lat: 40.75413, lon: -73.96908,
        alt: ['两排高楼间向前延伸的多车道街道。','A wide avenue flanked by tall buildings.','Una avenida ancha entre edificios altos.','ऊँची इमारतों के बीच चौड़ी सड़क।','شارع واسع تحيط به مبانٍ شاهقة.']
      },
      {
        id: '135217988554432', commons: 200383580, taken: '2019-12-15T14:58:00Z',
        lat: 40.752425, lon: -73.97033,
        alt: ['黄色出租车驶过曼哈顿街口。','A yellow cab crossing an intersection in Manhattan.','Un taxi amarillo cruza una intersección en Manhattan.','मैनहैटन के चौराहे से गुज़रती पीली टैक्सी।','سيارة أجرة صفراء تعبر تقاطعًا في مانهاتن.']
      },
      {
        id: '571676443804326', commons: 200383748, taken: '2019-12-15T14:59:39Z',
        lat: 40.751962, lon: -73.97134,
        alt: ['两侧停满汽车的曼哈顿街道。','Parked cars on both sides of a Manhattan side street.','Coches estacionados a ambos lados de una calle de Manhattan.','मैनहैटन की एक गली के दोनों ओर खड़ी कारें।','سيارات متوقفة على جانبي شارع في مانهاتن.']
      }
    ]
  },
  {
    key: 'ba', name: ['布宜诺斯艾利斯','Buenos Aires','Buenos Aires','ब्यूनस आयर्स','بوينس آيرس'], location: ['阿根廷 · 布宜诺斯艾利斯','Buenos Aires, Argentina','Buenos Aires, Argentina','ब्यूनस आयर्स, अर्जेंटीना','بوينس آيرس، الأرجنتين'],
    road: ['七月九日大道','Av. 9 de Julio','Av. 9 de Julio','9 दे जूलियो एवेन्यू','شارع 9 يوليو'], zone: 'America/Argentina/Buenos_Aires', first: 1,
    author: 'kaartcam', width: 1280, height: 720,
    angle: 0, scale: 50, bar: 18.75,
    points: [[505.6,1228.3],[507.2,977.1],[493.7,721.3],[457.4,449.9],[432.8,181.7]],
    path: '505.6,1228.3 505.4,1218.7 506.0,1208.4 511.4,1211.4 512.7,1206.8 512.2,1196.6 511.7,1190.2 511.4,1181.8 511.1,1173.4 510.7,1163.8 510.3,1154.1 509.9,1144.0 509.6,1133.9 509.2,1123.2 508.9,1112.6 508.6,1101.1 508.4,1089.6 509.1,1077.9 509.8,1066.2 509.4,1052.7 508.9,1039.3 508.4,1024.3 507.9,1009.3 507.5,993.2 507.2,977.1 506.9,960.3 506.6,943.6 506.0,926.2 505.4,908.8 504.9,891.0 504.3,873.1 503.5,854.6 502.6,836.2 501.6,817.6 500.6,799.1 499.3,779.8 497.9,760.5 495.8,740.9 493.7,721.3 490.9,701.4 488.1,681.5 485.1,661.5 482.1,641.4 479.1,620.9 476.0,600.3 473.1,579.7 470.1,559.0 467.5,537.6 464.8,516.2 462.2,494.3 459.6,472.4 457.4,449.9 455.2,427.4 453.0,404.8 450.9,382.3 448.8,359.7 446.8,337.1 444.6,314.6 442.5,292.0 440.6,269.9 438.7,247.7 436.7,225.7 434.7,203.7 432.8,181.7',
    samples: [
      {
        id: '566477939396138', commons: 182290033, taken: '2024-08-23T12:21:22Z',
        lat: -34.59843992, lon: -58.38176867,
        alt: ['阳光透过云层，车流沿着林荫大道前进。','Sunlight through clouds over a tree-lined avenue.','Sol entre las nubes sobre una avenida arbolada.','पेड़ों वाली सड़क पर बादलों से छनती धूप।','أشعة الشمس تخترق السحب فوق شارع تصطف فيه الأشجار.']
      },
      {
        id: '563632262714679', commons: 182290073, taken: '2024-08-23T12:22:01Z',
        lat: -34.59779992, lon: -58.38176383,
        alt: ['白色皮卡驶过宽阔的林荫路口。','A white pickup at a tree-lined intersection.','Una camioneta blanca en un cruce arbolado.','पेड़ों वाले चौराहे पर एक सफेद पिकअप।','شاحنة صغيرة بيضاء عند تقاطع تحيط به الأشجار.']
      },
      {
        id: '1057282829282083', commons: 182290096, taken: '2024-08-23T12:22:08Z',
        lat: -34.59714807, lon: -58.38180561,
        alt: ['乌云下的多车道林荫大道。','Trees lining the avenue beneath storm clouds.','Una amplia avenida arbolada bajo nubes oscuras.','घने बादलों के नीचे पेड़ों से घिरी चौड़ी सड़क।','شارع واسع تصطف فيه الأشجار تحت سحب داكنة.']
      },
      {
        id: '537280595702154', commons: 182290114, taken: '2024-08-23T12:22:14Z',
        lat: -34.59645631, lon: -58.38191791,
        alt: ['汽车从树影中驶向远处的路口。','Vehicles approaching an intersection under the trees.','Vehículos que se acercan al cruce a la sombra de los árboles.','पेड़ों की छाया में चौराहे की ओर जाती गाड़ियाँ।','سيارات تقترب من التقاطع في ظل الأشجار.']
      },
      {
        id: '867853442121974', commons: 182290138, taken: '2024-08-23T12:22:20Z',
        lat: -34.59577294, lon: -58.38199394,
        alt: ['中央绿化带旁的直行车道。','Straight-ahead lanes beside the planted median.','Carriles de frente junto a la mediana ajardinada.','हरे डिवाइडर के बगल में सीधे आगे जाने वाली लेन।','مسارات تسير إلى الأمام بجوار جزيرة وسطية مزروعة.']
      }
    ]
  },
  {
    key: 'lnd', name: ['伦敦','London','Londres','लंदन','لندن'], location: ['英国 · 伦敦','London, UK','Londres, Reino Unido','लंदन, ब्रिटेन','لندن، المملكة المتحدة'],
    road: ['苏豪区','Soho','Soho','सोहो','سوهو'], zone: 'Europe/London', first: 1,
    author: 'wasd42', width: 1280, height: 960,
    angle: 0, scale: 100, bar: 20.776,
    points: [[416.5,1228.5],[605.5,945.8],[584.6,733.9],[455.1,465.9],[334.5,181.5]],
    path: '416.5,1228.5 459.6,1173.0 461.7,1168.9 467.3,1155.1 506.3,1069.0 545.8,1013.8 605.5,945.8 632.0,921.4 643.1,913.3 671.9,891.6 680.7,883.6 669.3,841.8 657.8,825.2 650.6,815.2 625.0,779.9 618.9,771.9 584.6,733.9 570.0,718.7 563.5,709.4 550.9,684.3 533.1,645.3 529.0,638.8 520.9,617.7 518.2,612.3 510.0,592.8 507.5,587.1 504.5,582.1 463.9,488.4 455.1,465.9 445.8,444.0 421.1,392.3 380.6,307.3 372.8,293.5 354.1,252.2 346.4,237.0 345.0,233.1 334.5,181.5',
    samples: [
      {
        id: '798221917495334', commons: 195394276, taken: '2021-03-31T13:22:59Z',
        lat: 51.5102286, lon: -0.1344563,
        alt: ['伦敦街角的弧形建筑和行人。','Pedestrians beside a curved corner building in London.','Peatones junto a un edificio de fachada curva en Londres.','लंदन में घुमावदार इमारत के पास पैदल यात्री।','مشاة بجوار مبنى بواجهة منحنية في لندن.']
      },
      {
        id: '1100770200332432', commons: 195394691, taken: '2021-03-31T13:23:43Z',
        lat: 51.51152866, lon: -0.13305974,
        alt: ['苏豪区街口两旁的石砌和红砖建筑。','Stone and red brick facades at an intersection in Soho.','Fachadas de piedra y ladrillo en un cruce del Soho.','सोहो के चौराहे पर पत्थर और लाल ईंटों की इमारतें।','واجهات من الحجر والطوب الأحمر عند تقاطع في سوهو.']
      },
      {
        id: '396377138124969', commons: 195394801, taken: '2021-03-31T13:24:09Z',
        lat: 51.51250378, lon: -0.13321423,
        alt: ['伦敦狭窄街道上的商店和货车。','A van and shops on a narrow London street.','Tiendas y una furgoneta en una calle estrecha de Londres.','लंदन की तंग सड़क पर दुकानें और एक वैन।','متاجر وشاحنة صغيرة في شارع ضيق بلندن.']
      },
      {
        id: '519022435781116', commons: 195394241, taken: '2021-03-31T13:24:49Z',
        lat: 51.5137362, lon: -0.134171,
        alt: ['白色楼房和红砖楼之间停放的汽车。','Parked cars between white facades and brick buildings.','Coches aparcados entre edificios blancos y de ladrillo.','सफेद और लाल ईंटों की इमारतों के बीच खड़ी कारें।','سيارات متوقفة بين مبانٍ بيضاء وأخرى من الطوب الأحمر.']
      },
      {
        id: '471616054062378', commons: 195394591, taken: '2021-03-31T13:25:14Z',
        lat: 51.5150443, lon: -0.1350627,
        alt: ['伦敦街道上的白色货车和行人。','A white van and pedestrians in London.','Una furgoneta blanca y peatones en Londres.','लंदन की सड़क पर एक सफेद वैन और पैदल यात्री।','شاحنة بيضاء ومشاة في شارع بلندن.']
      }
    ]
  },
  {
    key: 'nbo', name: ['内罗毕','Nairobi','Nairobi','नैरोबी','نيروبي'], location: ['肯尼亚 · 内罗毕','Nairobi, Kenya','Nairobi, Kenia','नैरोबी, केन्या','نيروبي، كينيا'],
    road: ['乌呼鲁公路','Uhuru Highway','Autopista Uhuru','उहुरू हाईवे','طريق أوهورو السريع'], zone: 'Africa/Nairobi', first: 2,
    author: 'reggie', width: 1280, height: 720,
    angle: 12, scale: 250, bar: 22.563,
    points: [[615.8,1228],[544.6,934.4],[520.4,705.6],[423.6,421.8],[324.2,182]],
    path: '615.8,1228.0 602.3,1170.4 587.8,1109.2 573.7,1045.1 558.9,981.6 544.6,934.4 529.9,898.6 544.1,863.1 545.6,816.8 540.4,763.4 520.4,705.6 498.9,643.6 477.1,580.6 458.1,525.1 440.0,473.5 423.6,421.8 403.6,365.3 380.2,300.9 357.6,241.0 343.0,202.4 324.2,182.0',
    samples: [
      {
        id: '611124389943968', commons: 182829484, taken: '2017-12-12T08:28:19Z',
        lat: -1.30309082, lon: 36.82555242,
        alt: ['宽阔的内罗毕公路和路旁的广告牌。','Billboards beside a broad road in Nairobi.','Vallas publicitarias junto a una carretera ancha en Nairobi.','नैरोबी की चौड़ी सड़क के किनारे विज्ञापन बोर्ड।','لوحات إعلانية بجانب طريق واسع في نيروبي.']
      },
      {
        id: '566353887679503', commons: 182829504, taken: '2017-12-12T08:28:39Z',
        lat: -1.30020719, lon: 36.82416812,
        alt: ['前方的信号灯和绿化带。','Traffic lights beside a green median.','Semáforos y una mediana con vegetación.','ट्रैफ़िक लाइट और हरा डिवाइडर।','إشارات مرور وجزيرة وسطية خضراء.']
      },
      {
        id: '506467693735241', commons: 182829514, taken: '2017-12-12T08:28:59Z',
        lat: -1.29789082, lon: 36.82341332,
        alt: ['内罗毕公路两侧的树木和广告牌。','Roadside trees and signs along a highway in Nairobi.','Árboles y carteles a ambos lados de la carretera en Nairobi.','नैरोबी में सड़क के दोनों ओर पेड़ और बोर्ड।','أشجار ولافتات على جانبي الطريق في نيروبي.']
      },
      {
        id: '530302794653841', commons: 182829523, taken: '2017-12-12T08:29:19Z',
        lat: -1.29516445, lon: 36.82178533,
        alt: ['公路前方的高楼和车辆。','A tower above the traffic in the distance.','Una torre al fondo de la carretera con tráfico.','आगे सड़क पर गाड़ियाँ और दूर एक ऊँची इमारत।','برج يطل على حركة المرور في البعيد.']
      },
      {
        id: '519505255726428', commons: 182829536, taken: '2017-12-12T08:29:39Z',
        lat: -1.29289956, lon: 36.82022729,
        alt: ['树荫下的行人和路口的摩托车。','Pedestrians and motorbikes by a tree-lined crossing.','Peatones y motocicletas en un cruce arbolado.','पेड़ों की छाया में पैदल यात्री और चौराहे पर मोटरसाइकिलें।','مشاة ودراجات نارية عند تقاطع تظلله الأشجار.']
      }
    ]
  },
]
