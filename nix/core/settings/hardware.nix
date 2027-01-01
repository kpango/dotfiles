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
      # /proc/acpi/ibm/thermal lists 8 slots (unused ones read 0 / -128); 0 and 1 are CPU and the
      # second ThinkPad sensor. (/proc/acpi/ibm/fan is the fan file, not a sensor: thinkfan exits
      # with "Unknown file format".) The hwmonN number of coretemp changes between boots, so it is
      # not listed.
      {
        type = "tpacpi";
        query = "/proc/acpi/ibm/thermal";
        indices = [
          0
          1
        ];
      }
      {
        type = "hwmon";
        query = "/sys/devices/virtual/thermal/thermal_zone0/temp";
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
