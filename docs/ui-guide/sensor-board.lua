-- A small sensor board: reads a VL53L0X over I2C, reports over UART,
-- shifts the value out over SPI and pulses a "busy" line.
local SCK, MOSI, TX, CS, BUSY, ALARM = 18, 19, 20, 22, 40, 41
i2c.setup(8, 9, 100000)
uart.setup(TX, 115200)
i2c.write(0x29, 0x0A, 0x04)             -- "new sample" sets the status bits polled below
i2c.write(0x29, 0x0B, 0x01)
gpio.mode(SCK, "out", 0) gpio.mode(MOSI, "out", 0) gpio.mode(CS, "out", 1) gpio.mode(BUSY, "out", 0) gpio.mode(ALARM, "out", 0)
-- D3: wired to the analyzer but unused; held low, or it picks up the UART next to it.
gpio.mode(21, "out", 0)
local stop = time.ms() + 280000
local n, bad = 0, 0
while time.ms() < stop do
  local t = time.ms()
  gpio.write(BUSY, 1)
  local ok, mm = pcall(function()
    i2c.write(0x29, 0x00, 0x01)
    for _ = 1, 40 do
      if i2c.write_read(0x29, 0x13, 1):byte() & 7 ~= 0 then break end
      time.sleep(2)
    end
    local s = i2c.write_read(0x29, 0x1E, 2)
    i2c.write(0x29, 0x0B, 0x01)
    return s:byte(1) << 8 | s:byte(2)
  end)
  gpio.write(BUSY, 0)
  n = n + 1
  if not ok then bad = bad + 1 mm = 0 end
  gpio.write(CS, 0)
  gpio.shift_out(MOSI, SCK, {0xA5, mm >> 8, mm & 0xFF})
  gpio.write(CS, 1)
  uart.write(("#%d distance %d mm\r\n"):format(n, mm))
  if n % 40 == 0 then                     -- rare: one short pulse every 4 s
    gpio.write(ALARM, 1) time.delay_us(300) gpio.write(ALARM, 0)
  end
  if n <= 3 then print(n, ok, mm, time.ms() - t) end
  time.sleep(math.max(1, 100 - (time.ms() - t)))
end
uart.close() i2c.close()
for _, p in ipairs{SCK, MOSI, CS, BUSY, ALARM, 21} do gpio.mode(p, "off") end
print(n, "rounds", bad, "bad")
