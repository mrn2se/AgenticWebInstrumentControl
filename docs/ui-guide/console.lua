-- A tiny serial console on UART0 (GP12 TX, GP13 RX), wired to a USB-UART adapter.
i2c.setup(8, 9, 100000)
i2c.write(0x29, 0x0A, 0x04) i2c.write(0x29, 0x0B, 0x01)
uart.setup(12, 115200, 13)
local function distance()
  i2c.write(0x29, 0x00, 0x01)
  for _ = 1, 40 do
    if i2c.write_read(0x29, 0x13, 1):byte() & 7 ~= 0 then break end
    time.sleep(2)
  end
  local s = i2c.write_read(0x29, 0x1E, 2)
  i2c.write(0x29, 0x0B, 0x01)
  return s:byte(1) << 8 | s:byte(2)
end
local t0 = time.ms()
local commands = {
  help = function() return "commands: help, id, distance, uptime" end,
  id = function() return ("VL53L0X at 0x29, model 0x%02X"):format(i2c.write_read(0x29, 0xC0, 1):byte()) end,
  distance = function() return ("%d mm"):format(distance()) end,
  uptime = function() return ("%.1f s"):format((time.ms() - t0) / 1000) end,
}
uart.write("\r\nsensor board ready, try help\r\n> ")
local line, stop = "", time.ms() + 100000
while time.ms() < stop do
  for c in uart.read(64, 50):gmatch(".") do
    if c == "\r" or c == "\n" then
      uart.write("\r\n")
      if line ~= "" then
        local f = commands[line]
        uart.write((f and f() or "unknown command: " .. line) .. "\r\n")
      end
      uart.write("> ") line = ""
    elseif c == "\b" or c == "\127" then
      if #line > 0 then line = line:sub(1, -2) uart.write("\b \b") end
    else line = line .. c uart.write(c) end
  end
end
uart.close() i2c.close()
