node -e "const r = require('./robotjs.node'); r.moveMouse(338, 1052); r.mouseClick();"
node -e "setTimeout(() => console.log(require('./robotjs.node').getMousePos()), 3000)"
node -e "const r = require('./robotjs.node'); r.moveMouse(564, 877); r.mouseClick()"