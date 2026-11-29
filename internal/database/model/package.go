package model

// PackagePort is the public listener; its packages may share physical inbounds.
type PackagePort struct {
	Id     int `json:"id" gorm:"primaryKey;autoIncrement"`
	UserID int `json:"-" gorm:"uniqueIndex:package_port_owner"`
	Port   int `json:"port" gorm:"uniqueIndex:package_port_owner"`
}

// PackageProfile separates commercial names and clients from transport routing.
type PackageProfile struct {
	Id          int    `json:"id" gorm:"primaryKey;autoIncrement"`
	UserID      int    `json:"-" gorm:"uniqueIndex:package_profile_name"`
	PortID      int    `json:"portId" gorm:"uniqueIndex:package_profile_name"`
	Name        string `json:"name" gorm:"uniqueIndex:package_profile_name;size:256"`
	SNI         string `json:"sni"`
	InboundID   int    `json:"inboundId"`
	HostGroupID string `json:"hostGroupId"`
	ClientGroup string `json:"clientGroup"`
}
