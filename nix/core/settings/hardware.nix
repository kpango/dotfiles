{
  maintenance = {
    fstrim = true;
    locate = true;
  };
  battery = {
    startCharge = 60;
    stopCharge = 90;
  };
  tlp = {
    runtimePmDriverBlacklist = "amdgpu nouveau nvidia radeon";
    restoreThresholdsOnBat = 1;
    wolDisable = "N";
  };
  thinkfan = {
    sensors = [
      {
        type = "tpacpi";
        query = "/proc/acpi/ibm/fan";
      }
      {
        type = "hwmon";
        query = "/sys/devices/virtual/thermal/thermal_zone0/temp";
      }
      {
        type = "hwmon";
        query = "/sys/devices/platform/coretemp.0/hwmon/hwmon1/temp1_input";
      }
    ];
    levels = [
      [
        0
        0
        47
      ]
      [
        1
        45
        49
      ]
      [
        2
        47
        52
      ]
      [
        3
        50
        57
      ]
      [
        4
        55
        62
      ]
      [
        5
        60
        77
      ]
      [
        7
        73
        93
      ]
      [
        127
        85
        32767
      ]
    ];
  };
}
