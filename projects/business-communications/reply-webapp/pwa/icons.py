from PIL import Image, ImageDraw
from pathlib import Path
image = Image.new('RGB', (1024,1024), '#303950')
draw = ImageDraw.Draw(image)
draw.rounded_rectangle((176,222,848,736),126,fill='white')
draw.polygon([(330,690),(310,832),(510,690)],fill='white')
draw.line([(330,480),(464,599),(694,361)],fill='#227a54',width=68,joint='curve')
for size in (192,512):
    image.resize((size,size),Image.Resampling.LANCZOS).save(Path(__file__).with_name(f'icon-{size}.png'))
