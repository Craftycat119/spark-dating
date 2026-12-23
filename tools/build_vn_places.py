"""Собирает app/data/vn_places.json — города Вьетнама и популярные места (Муйне, Намбан, Сапа…) для поиска города в профиле.

Список ручной: все города (thành phố) и известные курорты/посёлки, где живут и отдыхают русскоязычные.
Координаты — из GeoNames (cities1000, CC BY 4.0), если место там есть, иначе — центр по карте (указан в списке).
Запуск: python tools/build_vn_places.py <cities.json из github.com/lutangar/cities.json> app/data/vn_places.json
"""
import json
import sys
import unicodedata

# (по-русски, по-вьетнамски, [другие написания], (широта, долгота) — если в GeoNames нет). Порядок = важность в выдаче.
PLACES = [
    ("Хошимин", "Ho Chi Minh City", ["Сайгон", "Хо Ши Мин", "Хошимин", "Saigon", "Hồ Chí Minh", "HCMC"], None),
    ("Ханой", "Hanoi", ["Hà Nội"], (21.0285, 105.8542)),
    ("Дананг", "Da Nang", ["Đà Nẵng", "Да Нанг"], None),
    ("Нячанг", "Nha Trang", ["Ня Чанг"], None),
    ("Хайфон", "Haiphong", ["Hải Phòng", "Хайфонг"], None),
    ("Кантхо", "Cần Thơ", ["Can Tho", "Кан Тхо"], None),
    ("Далат", "Đà Lạt", ["Da Lat", "Dalat", "Да Лат"], (11.9404, 108.4583)),
    ("Муйне", "Mui Ne", ["Mũi Né", "Муй Не", "Мюйне", "Муйнэ", "Мунь Э", "Муне", "Муй Нэ"], None),
    ("Фантхьет", "Phan Thiết", ["Phan Thiet", "Фантьет", "Фан Тьет"], None),
    ("Фукуок", "Dương Đông", ["Phú Quốc", "Phu Quoc", "Зыонгдонг", "Фу Куок"], None),
    ("Хюэ", "Huế", ["Hue", "Хуэ"], None),
    ("Хойан", "Hội An", ["Hoi An", "Хой Ан"], (15.8801, 108.3380)),
    ("Вунгтау", "Vũng Tàu", ["Vung Tau", "Вунг Тау"], None),
    ("Камрань", "Cam Ranh", ["Камрань"], None),
    ("Намбан", "Nam Ban", ["Нам Бан", "Nam Ban Lâm Hà"], (11.8340, 108.3330)),
    ("Сапа", "Sa Pa", ["Sapa", "Шапа"], None),
    ("Халонг", "Hạ Long", ["Ha Long", "Ха Лонг"], (20.9517, 107.0800)),
    ("Куинён", "Quy Nhơn", ["Qui Nhon", "Quy Nhon", "Куинон", "Куи Нён"], None),
    ("Бьенхоа", "Biên Hòa", ["Bien Hoa", "Биенхоа"], (10.9574, 106.8427)),
    ("Тхудык", "Thủ Đức", ["Thu Duc", "Тху Дык"], None),
    ("Ниньбинь", "Ninh Bình", ["Ninh Binh", "Нинь Бинь"], (20.2506, 105.9745)),
    ("Тамкок", "Tam Cốc", ["Tam Coc", "Там Кок"], (20.2153, 105.9372)),
    ("Фонгня", "Phong Nha", ["Фонг Ня"], (17.6101, 106.3101)),
    ("Кондао", "Côn Đảo", ["Con Dao", "Кон Дао", "Côn Sơn"], None),
    ("Катба", "Cát Bà", ["Cat Ba", "Кат Ба"], None),
    ("Хотрам", "Hồ Tràm", ["Ho Tram", "Хо Трам", "Хо Чам"], (10.4867, 107.4197)),
    ("Лонгхай", "Long Hải", ["Long Hai", "Лонг Хай"], (10.3920, 107.2370)),
    ("Кега", "Kê Gà", ["Ke Ga", "Ке Га"], (10.6992, 107.9958)),
    ("Лаги", "La Gi", ["Lagi", "Ла Зи", "Лазы"], None),
    ("Ниньчы", "Ninh Chữ", ["Ninh Chu", "Нинь Чу"], (11.5967, 109.0397)),
    ("Фанранг", "Phan Rang-Tháp Chàm", ["Phan Rang", "Фан Ранг", "Фанранг-Тхапчам"], (11.5650, 108.9886)),
    ("Зоклет", "Dốc Lết", ["Doc Let", "Док Лет", "Зок Лет"], (12.5267, 109.3436)),
    ("Ниньхоа", "Ninh Hòa", ["Ninh Hoa"], None),
    ("Анток", "An Thới", ["An Thoi", "Ан Тхой"], None),
    ("Баолок", "Bảo Lộc", ["Bao Loc", "Бао Лок"], None),
    ("Буонматхуот", "Buôn Ma Thuột", ["Buon Ma Thuot", "Буон Ма Тхуот", "Банметхуот"], (12.6667, 108.0500)),
    ("Плейку", "Pleiku", ["Плейку"], None),
    ("Контум", "Kon Tum", ["Кон Тум"], None),
    ("Зянгиа", "Gia Nghĩa", ["Gia Nghia"], None),
    ("Туихоа", "Tuy Hòa", ["Tuy Hoa", "Туй Хоа"], None),
    ("Куангнгай", "Quảng Ngãi", ["Quang Ngai"], None),
    ("Лишон", "Lý Sơn", ["Ly Son", "Ли Сон"], None),
    ("Тамки", "Tam Kỳ", ["Tam Ky"], None),
    ("Донгха", "Đông Hà", ["Ðông Hà", "Dong Ha"], (16.8163, 107.1003)),
    ("Донгхой", "Đồng Hới", ["Dong Hoi"], None),
    ("Хатинь", "Hà Tĩnh", ["Ha Tinh"], None),
    ("Винь", "Vinh", ["Винь"], None),
    ("Кыало", "Cửa Lò", ["Cua Lo", "Куа Ло"], (18.8167, 105.7167)),
    ("Тханьхоа", "Thanh Hóa", ["Thanh Hoa"], (19.8067, 105.7852)),
    ("Шамшон", "Sầm Sơn", ["Sam Son", "Сам Сон"], None),
    ("Тамдиеп", "Tam Điệp", ["Tam Diep"], (20.1544, 105.9167)),
    ("Намдинь", "Nam Định", ["Nam Dinh"], (20.4200, 106.1683)),
    ("Тхайбинь", "Thái Bình", ["Thai Binh"], None),
    ("Фули", "Phủ Lý", ["Phu Ly"], None),
    ("Хынгиен", "Hưng Yên", ["Hung Yen"], None),
    ("Хайзыонг", "Hải Dương", ["Hai Duong"], None),
    ("Тилинь", "Chí Linh", ["Chi Linh"], None),
    ("Бакнинь", "Bắc Ninh", ["Bac Ninh"], None),
    ("Тышон", "Từ Sơn", ["Tu Son"], None),
    ("Бакзянг", "Bắc Giang", ["Bac Giang"], None),
    ("Виньиен", "Vĩnh Yên", ["Vinh Yen"], None),
    ("Фукиен", "Phúc Yên", ["Phuc Yen"], None),
    ("Тамдао", "Tam Đảo", ["Tam Dao"], None),
    ("Вьетчи", "Việt Trì", ["Viet Tri"], None),
    ("Тхайнгуен", "Thái Nguyên", ["Thai Nguyen"], None),
    ("Шонгконг", "Sông Công", ["Song Cong"], (21.4833, 105.8500)),
    ("Фоиен", "Phổ Yên", ["Pho Yen"], None),
    ("Хоабинь", "Hòa Bình", ["Hoa Binh"], (20.8133, 105.3383)),
    ("Майтяу", "Mai Châu", ["Mai Chau", "Май Чау"], (20.6573, 105.0836)),
    ("Шонла", "Sơn La", ["Son La", "Сон Ла"], None),
    ("Дьенбьенфу", "Điện Biên Phủ", ["Dien Bien Phu", "Дьен Бьен Фу"], (21.3860, 103.0230)),
    ("Лайтяу", "Lai Châu", ["Lai Chau"], None),
    ("Лаокай", "Lào Cai", ["Lao Cai", "Лао Кай"], None),
    ("Бакха", "Bắc Hà", ["Bac Ha"], None),
    ("Иенбай", "Yên Bái", ["Yen Bai"], None),
    ("Хазянг", "Hà Giang", ["Ha Giang", "Ха Зянг"], None),
    ("Донгван", "Đồng Văn", ["Dong Van"], (23.2786, 105.3631)),
    ("Туенкуанг", "Tuyên Quang", ["Tuyen Quang"], None),
    ("Каобанг", "Cao Bằng", ["Cao Bang"], None),
    ("Бакан", "Bắc Kạn", ["Bac Kan"], None),
    ("Лангшон", "Lạng Sơn", ["Lang Son", "Ланг Сон"], None),
    ("Камфа", "Cẩm Phả", ["Cam Pha"], None),
    ("Уонгби", "Uông Bí", ["Uong Bi", "Thành Phố Uông Bí"], None),
    ("Донгчиеу", "Đông Triều", ["Dong Trieu", "Thị Trấn Đông Triều"], None),
    ("Монгкай", "Móng Cái", ["Mong Cai"], None),
    ("Вандон", "Vân Đồn", ["Van Don", "Cái Rồng"], (21.0700, 107.4200)),
    ("Тэйнинь", "Tây Ninh", ["Tay Ninh"], None),
    ("Донгшоай", "Đồng Xoài", ["Dong Xoai"], None),
    ("Тхузаумот", "Thủ Dầu Một", ["Thu Dau Mot", "Тху Зау Мот"], None),
    ("Тхуанан", "Thuận An", ["Thuan An"], None),
    ("Зиан", "Dĩ An", ["Di An"], None),
    ("Тануен", "Tân Uyên", ["Tan Uyen"], None),
    ("Бенкат", "Bến Cát", ["Ben Cat"], None),
    ("Лонгкхань", "Long Khánh", ["Long Khanh"], None),
    ("Бариа", "Bà Rịa", ["Ba Ria", "Thành Phố Bà Rịa"], None),
    ("Фуми", "Phú Mỹ", ["Phu My"], None),
    ("Танан", "Tân An", ["Tan An"], None),
    ("Мито", "Mỹ Tho", ["My Tho", "Ми Тхо"], None),
    ("Гоконг", "Gò Công", ["Go Cong"], None),
    ("Бенче", "Bến Tre", ["Ben Tre", "Бен Тре"], None),
    ("Чавинь", "Trà Vinh", ["Tra Vinh"], None),
    ("Виньлонг", "Vĩnh Long", ["Vinh Long"], None),
    ("Каолань", "Cao Lãnh", ["Cao Lanh"], None),
    ("Шадек", "Sa Đéc", ["Sa Dec", "Са Дек"], None),
    ("Хонгнгы", "Hồng Ngự", ["Hong Ngu"], None),
    ("Лонгсуйен", "Long Xuyên", ["Long Xuyen"], None),
    ("Тяудок", "Châu Đốc", ["Chau Doc", "Чау Док"], None),
    ("Ратьзя", "Rạch Giá", ["Rach Gia", "Ракзя", "Рач Зя"], None),
    ("Хатьен", "Hà Tiên", ["Ha Tien", "Ха Тиен"], None),
    ("Витхань", "Vị Thanh", ["Vi Thanh"], None),
    ("Нгабай", "Ngã Bảy", ["Nga Bay"], None),
    ("Шокчанг", "Sóc Trăng", ["Soc Trang", "Сокчанг"], None),
    ("Бакльеу", "Bạc Liêu", ["Bac Lieu"], None),
    ("Камау", "Cà Mau", ["Ca Mau", "Ка Мау"], None),
]


def plain(s):
    s = s.replace("đ", "d").replace("Đ", "D").replace("Ð", "D")
    return "".join(c for c in unicodedata.normalize("NFD", s) if unicodedata.category(c) != "Mn")


if __name__ == "__main__":
    src, out = sys.argv[1], sys.argv[2]
    geo = {}
    for c in json.load(open(src, encoding="utf-8")):
        if c.get("country") == "VN":
            geo.setdefault(c["name"], (round(float(c["lat"]), 4), round(float(c["lng"]), 4)))
    rows, missing = [], []
    for ru, vi, alt, coords in PLACES:
        if coords is None:
            coords = next((geo[n] for n in [vi, *alt] if n in geo), None)
        if coords is None:
            missing.append(vi)
            continue
        latin = sorted({vi, *(a for a in alt if not any("а" <= ch.lower() <= "я" for ch in a))})
        cyr = sorted({a for a in alt if any("а" <= ch.lower() <= "я" for ch in a)} - {ru})
        rows.append({"name": ru, "vi": vi, "latin": latin, "ru": cyr, "lat": coords[0], "lon": coords[1]})
    if missing:
        sys.exit(f"Нет координат: {missing}")
    json.dump(rows, open(out, "w", encoding="utf-8"), ensure_ascii=False, indent=0)
    print(len(rows), "мест")
